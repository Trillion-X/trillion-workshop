// src/store/through_the_run_proxy.rs
//
// Purpose: The one Postgres client every Postgres link talks over (`Pipelined`): tokio-postgres on its own small runtime, so
// statements are pipelined (every statement of a send goes before any answer is awaited, one round trip for all of them), with
// the database's notifications (`LISTEN`) heard on a channel. It is opened one of two ways. A run the engine keeps in its
// sandbox reaches the network only through the run's own loopback proxy, which the engine names in HTTPS_PROXY; the engine
// opens a CONNECT tunnel only to a host every value the run holds may go to (the vault entry's `hosts`), so a login never
// reaches another host. The sandbox lets a run connect out to that proxy's port and to nothing else, and lets it listen on no
// port at all (the engine's container profile denies every network operation it does not name), so the client is handed the
// tunnel itself: one CONNECT to the database's host and port, and the client's own protocol and TLS run over that stream
// (tokio-postgres `connect_raw`), checked against the database's name (`through_proxy`). Any other run connects to the
// database's host and port itself and runs the same client over that socket (`direct`).
//
// Why one client for both (Dec 2 2026): a direct connection was the blocking `postgres` client, which sends one statement and
// waits for its answer before the next. Every change holds the store's one change order row (`ns_order`) from the statement
// that takes its number to its commit (src/store/mod.rs), so on a direct connection far from the database every change held
// it for one round trip a statement (a span's keep: about six, 4 s at this Mac's 0.7 s), and every writer of every process
// waited its turn. Pipelined, a change's number, writes, stamp and commit go in one send and the order row is held only while
// the database runs them.
//
// Non-Negotiable Invariants:
// - No port is opened here: the one socket is the run's own connection to the proxy, or to the database.
// - The proxy's answer is read up to its blank line and only a 200 opens the tunnel; any other answer is the connection's failure.
// - Nothing of the connection string is kept or printed here.
// - No send waits for its answers past `answer_within`: a send whose answers did not all come is `Unanswered`, and its
//   connection is never used again (its protocol state is unknown), so a lost answer can not hold a caller, or a transaction it
//   opened, for longer.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::mpsc;
use std::time::Duration;
use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};

/// One statement sent in a pipeline: a prepared one answering rows or a count, or plain statements with no parameters.
pub(super) enum Ask<'a> {
    Rows(&'a tokio_postgres::Statement, Vec<&'a (dyn tokio_postgres::types::ToSql + Sync)>),
    Count(&'a tokio_postgres::Statement, Vec<&'a (dyn tokio_postgres::types::ToSql + Sync)>),
    Simple(&'a str),
}

/// What one `Ask` was answered.
pub(super) enum Told {
    Rows(Vec<tokio_postgres::Row>),
    Count(u64),
    Done,
}

/// A send whose answers did not all come within the client's `answer_within`.
#[derive(Debug)]
pub(super) struct Unanswered;

/// How opening a pipelined client failed: the socket (its I/O failure) or the database's own refusal (a wrong password).
pub(super) enum Opening {
    Socket(io::Error),
    Database(tokio_postgres::Error),
}
impl From<io::Error> for Opening {
    fn from(error: io::Error) -> Self {
        Opening::Socket(error)
    }
}

/// A Postgres client that pipelines its statements over one connection: a CONNECT tunnel through the run's proxy, or a socket
/// to the database it opened itself.
pub(super) struct Pipelined {
    runtime: tokio::runtime::Runtime,
    client: tokio_postgres::Client,
    heard: mpsc::Receiver<()>,
    /// The longest a send waits for its answers (src/store/links.json `answer_seconds`).
    answer_within: Duration,
}

/// The host and port `config` names first.
fn host_and_port(config: &tokio_postgres::Config) -> io::Result<(String, u16)> {
    match config.get_hosts().first() {
        Some(tokio_postgres::config::Host::Tcp(host)) => Ok((host.clone(), config.get_ports().first().copied().unwrap_or(5432))),
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, "the database connection names no host")),
    }
}

impl Pipelined {
    /// Open `config`'s database through the proxy at `proxy` (an http:// loopback address), with `tls` for the database's name.
    pub(super) fn through_proxy<T>(config: &tokio_postgres::Config, proxy: &str, tls: T, answer_within: Duration) -> Result<Self, Opening>
    where
        T: MakeTlsConnect<tokio::net::TcpStream>,
        T::TlsConnect: Send,
        T::Stream: Send + 'static,
        <T::TlsConnect as TlsConnect<tokio::net::TcpStream>>::Future: Send,
    {
        let (host, port) = host_and_port(config)?;
        let far = tunnel(&proxy_address(proxy)?, &host, port)?;
        Self::over(far, &host, config, tls, answer_within)
    }

    /// Open `config`'s database by connecting to its host and port, each address the name resolves to tried in turn for at
    /// most `answer_within`, with `tls` for the database's name.
    pub(super) fn direct<T>(config: &tokio_postgres::Config, tls: T, answer_within: Duration) -> Result<Self, Opening>
    where
        T: MakeTlsConnect<tokio::net::TcpStream>,
        T::TlsConnect: Send,
        T::Stream: Send + 'static,
        <T::TlsConnect as TlsConnect<tokio::net::TcpStream>>::Future: Send,
    {
        let (host, port) = host_and_port(config)?;
        let mut last = io::Error::new(io::ErrorKind::NotFound, "the database's name resolves to no address");
        for address in (host.as_str(), port).to_socket_addrs()? {
            match TcpStream::connect_timeout(&address, answer_within) {
                Ok(far) => {
                    far.set_nodelay(true)?;
                    return Self::over(far, &host, config, tls, answer_within);
                }
                Err(error) => last = error,
            }
        }
        Err(Opening::Socket(last))
    }

    /// The client over an open socket `far` to the database (or to the tunnel's far end).
    fn over<T>(far: TcpStream, host: &str, config: &tokio_postgres::Config, mut tls: T, answer_within: Duration) -> Result<Self, Opening>
    where
        T: MakeTlsConnect<tokio::net::TcpStream>,
        T::TlsConnect: Send,
        T::Stream: Send + 'static,
        <T::TlsConnect as TlsConnect<tokio::net::TcpStream>>::Future: Send,
    {
        far.set_nonblocking(true)?;
        // One worker drives the connection between calls, so a notification is heard while no call is waiting.
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build()?;
        let connect = tls.make_tls_connect(host).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "the database's name is not a TLS name"))?;
        let (client, mut connection) = runtime.block_on(async {
            let stream = tokio::net::TcpStream::from_std(far).map_err(Opening::Socket)?;
            match tokio::time::timeout(answer_within, config.connect_raw(stream, connect)).await {
                Ok(opened) => opened.map_err(Opening::Database),
                Err(_) => Err(Opening::Socket(io::Error::new(io::ErrorKind::TimedOut, "the database did not answer its sign-in in time"))),
            }
        })?;
        let (tell, heard) = mpsc::channel();
        runtime.spawn(async move {
            loop {
                match std::future::poll_fn(|cx| connection.poll_message(cx)).await {
                    Some(Ok(tokio_postgres::AsyncMessage::Notification(_))) => {
                        if tell.send(()).is_err() {
                            return;
                        }
                    }
                    Some(Ok(_)) => {}
                    // The connection ended: every later call fails, and a wait hears that it ended.
                    _ => return,
                }
            }
        });
        Ok(Self { runtime, client, heard, answer_within })
    }

    /// Prepare every one of `texts` at once: every Parse is sent before any answer is awaited, so they cost one round trip
    /// together, however far the database is. `Unanswered` when the answers did not all come within `answer_within`.
    pub(super) fn prepare_all(&self, texts: &[&str]) -> Result<Vec<Result<tokio_postgres::Statement, tokio_postgres::Error>>, Unanswered> {
        let client = &self.client;
        self.runtime
            .block_on(async { tokio::time::timeout(self.answer_within, futures_util::future::join_all(texts.iter().map(|text| client.prepare(text)))).await })
            .map_err(|_| Unanswered)
    }

    /// Send every one of `asks`, in order, before awaiting any answer (the driver's pipelining: each request is written when its
    /// future is first polled, and `join_all` polls them in order), so they cost one round trip together. Each answers on its
    /// own; inside a transaction, a step after a failed one fails too, as the database answers it. `Unanswered` when the answers
    /// did not all come within `answer_within`.
    pub(super) fn send_all(&self, asks: &[Ask<'_>]) -> Result<Vec<Result<Told, tokio_postgres::Error>>, Unanswered> {
        let client = &self.client;
        let all = futures_util::future::join_all(asks.iter().map(|ask| async move {
            match ask {
                Ask::Rows(statement, params) => client.query(*statement, params).await.map(Told::Rows),
                Ask::Count(statement, params) => client.execute(*statement, params).await.map(Told::Count),
                Ask::Simple(sql) => client.batch_execute(sql).await.map(|()| Told::Done),
            }
        }));
        self.runtime.block_on(async { tokio::time::timeout(self.answer_within, all).await }).map_err(|_| Unanswered)
    }

    /// The connection ended: the proxy closed the tunnel (a quiet one, after its `quiet_ms`), or the database did.
    pub(super) fn is_closed(&self) -> bool {
        self.client.is_closed()
    }

    /// The next notification of a channel this connection listens on; an error once the connection has ended.
    pub(super) fn heard(&self) -> Result<(), mpsc::RecvError> {
        self.heard.recv()
    }
}

fn proxy_address(proxy: &str) -> io::Result<String> {
    let url = url::Url::parse(proxy).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "the run's proxy is not an address"))?;
    match (url.host_str(), url.port()) {
        (Some(host), Some(port)) => Ok(format!("{host}:{port}")),
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, "the run's proxy names no host and port")),
    }
}

fn tunnel(proxy: &str, host: &str, port: u16) -> io::Result<TcpStream> {
    let mut far = TcpStream::connect(proxy)?;
    far.set_nodelay(true)?;
    write!(far, "CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n")?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 || far.read(&mut byte)? == 0 {
            return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the run's proxy closed before it answered"));
        }
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head).split(' ').nth(1).unwrap_or("").to_owned();
    if status != "200" {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("the run's proxy did not open {host}:{port} (answered {status})")));
    }
    Ok(far)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Shutdown, TcpListener};

    fn join(client: TcpStream, far: TcpStream) {
        let (Ok(mut client_in), Ok(mut far_in)) = (client.try_clone(), far.try_clone()) else { return };
        let (mut client_out, mut far_out) = (client, far);
        std::thread::spawn(move || {
            let _ = io::copy(&mut client_in, &mut far_out);
            let _ = far_out.shutdown(Shutdown::Write);
        });
        let _ = io::copy(&mut far_in, &mut client_out);
        let _ = client_out.shutdown(Shutdown::Write);
    }

    /// A proxy that answers each CONNECT with `status`, and on a 200 joins it to the host the CONNECT names.
    pub(in crate::store) fn stand_in_proxy(status: &'static str) -> String {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
                    head.push(byte[0]);
                }
                let target = String::from_utf8_lossy(&head).split(' ').nth(1).unwrap().to_owned();
                write!(stream, "HTTP/1.1 {status}\r\n\r\n").unwrap();
                if status.starts_with("200") {
                    std::thread::spawn(move || join(stream, TcpStream::connect(target).unwrap()));
                }
            }
        });
        address
    }

    /// A real Postgres server for this test, in a temporary folder, stopped when the test ends.
    fn real_database() -> (postgresql_embedded::blocking::PostgreSQL, tokio_postgres::Config) {
        let mut postgres = postgresql_embedded::blocking::PostgreSQL::new(postgresql_embedded::Settings { timeout: None, ..Default::default() });
        postgres.setup().unwrap();
        postgres.start().unwrap();
        let settings = postgres.settings();
        let config: tokio_postgres::Config = format!("postgresql://{}:{}@127.0.0.1:{}/postgres?sslmode=disable",
            settings.username, settings.password, settings.port).parse().unwrap();
        (postgres, config)
    }

    #[test]
    fn the_database_answers_and_its_notifications_are_heard_through_the_proxy_with_no_port_opened() {
        let (postgres, config) = real_database();
        let proxy = stand_in_proxy("200 Connection established");
        let client = Pipelined::through_proxy(&config, &proxy, tokio_postgres::NoTls, Duration::from_secs(30)).ok().unwrap();
        let statement = client.prepare_all(&["SELECT 1::int8"]).ok().unwrap().pop().unwrap().unwrap();
        let mut told = client.send_all(&[Ask::Rows(&statement, vec![]), Ask::Simple("LISTEN t9; NOTIFY t9")]).ok().unwrap();
        assert!(matches!(told.pop(), Some(Ok(Told::Done))));
        let Some(Ok(Told::Rows(rows))) = told.pop() else { panic!("no rows") };
        assert_eq!(rows[0].get::<_, i64>(0), 1);
        assert!(client.heard().is_ok());
        let _ = postgres.stop();
    }

    #[test]
    fn a_tunnel_that_ended_is_known_closed_before_the_next_call() {
        let (postgres, config) = real_database();
        let proxy = stand_in_proxy("200 Connection established");
        let mut tunneled = config.clone();
        tunneled.application_name("t9-ended");
        let client = Pipelined::through_proxy(&tunneled, &proxy, tokio_postgres::NoTls, Duration::from_secs(30)).ok().unwrap();
        assert!(!client.is_closed());
        let settings = postgres.settings();
        let mut other = postgres::Client::connect(&format!("postgresql://{}:{}@127.0.0.1:{}/postgres", settings.username, settings.password, settings.port), postgres::NoTls).unwrap();
        other.batch_execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 't9-ended'").unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !client.is_closed() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(client.is_closed());
        let _ = postgres.stop();
    }

    #[test]
    fn a_proxy_that_refuses_the_host_fails_the_connection() {
        let config: tokio_postgres::Config = "postgresql://someone:a-password@203.0.113.9:5432/rows".parse().unwrap();
        let proxy = stand_in_proxy("403 Forbidden");
        let Some(Opening::Socket(failed)) = Pipelined::through_proxy(&config, &proxy, tokio_postgres::NoTls, Duration::from_secs(30)).err() else {
            panic!("a refused CONNECT is the socket's failure");
        };
        assert_eq!(failed.kind(), io::ErrorKind::PermissionDenied);
        assert!(!failed.to_string().contains("a-password"));
    }
}
