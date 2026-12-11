use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub type ObjectStoreFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, ObjectStoreError>> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObjectStoreConfig {
    pub method: String,
    #[serde(default)]
    pub settings: Value,
}

#[derive(Clone)]
pub struct ObjectStoreMethod {
    pub name: &'static str,
    pub build: fn(&Value) -> Result<Arc<dyn ObjectStore>, ObjectStoreError>,
}

#[derive(Default)]
pub struct ObjectStoreRegistry {
    methods: BTreeMap<&'static str, ObjectStoreMethod>,
}

impl ObjectStoreRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_method(mut self, method: ObjectStoreMethod) -> Self {
        self.methods.insert(method.name, method);
        self
    }

    pub fn build(
        &self,
        config: &ObjectStoreConfig,
    ) -> Result<Arc<dyn ObjectStore>, ObjectStoreError> {
        let method = self.methods.get(config.method.as_str()).ok_or_else(|| {
            ObjectStoreError::UnknownMethod {
                method: config.method.clone(),
            }
        })?;
        (method.build)(&config.settings)
    }
}

#[derive(Debug, Clone)]
pub struct ObjectToWrite {
    pub object_key: String,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShortLivedReadUrl {
    pub url: String,
    pub expires_at: String,
}

pub trait ObjectStore: Send + Sync {
    fn read_object<'a>(&'a self, object_key: &'a str) -> ObjectStoreFuture<'a, Vec<u8>>;

    fn write_object<'a>(
        &'a self,
        object: ObjectToWrite,
        bytes: Vec<u8>,
    ) -> ObjectStoreFuture<'a, ()>;

    fn build_read_url(
        &self,
        object_key: &str,
        ttl_secs: u64,
    ) -> Result<ShortLivedReadUrl, ObjectStoreError>;
}

#[derive(Debug, Clone, Deserialize)]
pub struct FilesystemObjectStoreConfig {
    pub root_dir: PathBuf,
}

#[derive(Debug, Clone)]
pub struct FilesystemObjectStore {
    root_dir: PathBuf,
}

impl FilesystemObjectStore {
    pub fn new(config: FilesystemObjectStoreConfig) -> Result<Self, ObjectStoreError> {
        if config.root_dir.as_os_str().is_empty() {
            return Err(ObjectStoreError::InvalidSettings(
                "filesystem object store root_dir must not be empty".to_string(),
            ));
        }
        Ok(Self {
            root_dir: config.root_dir,
        })
    }

    fn object_path(&self, object_key: &str) -> Result<PathBuf, ObjectStoreError> {
        object_path_inside(&self.root_dir, object_key)
    }
}

pub fn filesystem_object_store_method() -> ObjectStoreMethod {
    ObjectStoreMethod {
        name: "filesystem",
        build: build_filesystem_object_store,
    }
}

fn build_filesystem_object_store(
    settings: &Value,
) -> Result<Arc<dyn ObjectStore>, ObjectStoreError> {
    let config: FilesystemObjectStoreConfig = serde_json::from_value(settings.clone())
        .map_err(|e| ObjectStoreError::InvalidSettings(e.to_string()))?;
    Ok(Arc::new(FilesystemObjectStore::new(config)?))
}

impl ObjectStore for FilesystemObjectStore {
    fn read_object<'a>(&'a self, object_key: &'a str) -> ObjectStoreFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let path = self.object_path(object_key)?;
            fs::read(&path).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    ObjectStoreError::NotFound {
                        object_key: object_key.to_string(),
                    }
                } else {
                    ObjectStoreError::ReadBody(format!("{}: {error}", path.display()))
                }
            })
        })
    }

    fn write_object<'a>(
        &'a self,
        object: ObjectToWrite,
        bytes: Vec<u8>,
    ) -> ObjectStoreFuture<'a, ()> {
        Box::pin(async move {
            let path = self.object_path(&object.object_key)?;
            let parent = path.parent().ok_or_else(|| {
                ObjectStoreError::InvalidSettings(format!(
                    "filesystem object path has no parent: {}",
                    path.display()
                ))
            })?;
            fs::create_dir_all(parent).map_err(|error| {
                ObjectStoreError::Request(format!("{}: {error}", parent.display()))
            })?;
            let writing_path = path.with_file_name(format!(
                ".writing-{}",
                path.file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("object")
            ));
            fs::write(&writing_path, bytes).map_err(|error| {
                ObjectStoreError::Request(format!("{}: {error}", writing_path.display()))
            })?;
            fs::rename(&writing_path, &path)
                .map_err(|error| ObjectStoreError::Request(format!("{}: {error}", path.display())))
        })
    }

    fn build_read_url(
        &self,
        object_key: &str,
        ttl_secs: u64,
    ) -> Result<ShortLivedReadUrl, ObjectStoreError> {
        let path = self.object_path(object_key)?;
        Ok(ShortLivedReadUrl {
            url: format!("file://{}", path.display()),
            expires_at: format!("filesystem-read-url-ttl-seconds:{ttl_secs}"),
        })
    }
}

fn object_path_inside(root_dir: &Path, object_key: &str) -> Result<PathBuf, ObjectStoreError> {
    if object_key.trim().is_empty() {
        return Err(ObjectStoreError::InvalidSettings(
            "filesystem object key must not be empty".to_string(),
        ));
    }

    let mut path = PathBuf::from(root_dir);
    for component in Path::new(object_key).components() {
        match component {
            Component::Normal(segment) => path.push(segment),
            _ => {
                return Err(ObjectStoreError::InvalidSettings(format!(
                    "filesystem object key must be a relative normal path: {object_key}"
                )));
            }
        }
    }
    Ok(path)
}

#[derive(Debug, Error)]
pub enum ObjectStoreError {
    #[error("object store endpoint must start with http:// or https://: {0}")]
    InvalidEndpoint(String),
    #[error("object store method is not registered: {method}")]
    UnknownMethod { method: String },
    #[error("object store settings are invalid: {0}")]
    InvalidSettings(String),
    #[error("object store signing failed: {0}")]
    Signing(String),
    #[error("object store request failed: {0}")]
    Request(String),
    #[error("object store body read failed: {0}")]
    ReadBody(String),
    #[error("object store object not found at key '{object_key}'")]
    NotFound { object_key: String },
    #[error("object store returned HTTP {status} for key '{object_key}': {body}")]
    Status {
        status: u16,
        object_key: String,
        body: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_rejects_unregistered_method() {
        match ObjectStoreRegistry::new().build(&ObjectStoreConfig {
            method: "missing".to_string(),
            settings: Value::Null,
        }) {
            Ok(_) => panic!("unregistered object-store method was accepted"),
            Err(ObjectStoreError::UnknownMethod { method }) => assert_eq!(method, "missing"),
            Err(error) => panic!("wrong object-store error: {error}"),
        }
    }

    #[test]
    fn filesystem_object_store_round_trips_relative_keys() {
        let root =
            std::env::temp_dir().join(format!("bitfield-object-store-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let store = ObjectStoreRegistry::new()
            .with_method(filesystem_object_store_method())
            .build(&ObjectStoreConfig {
                method: "filesystem".to_string(),
                settings: serde_json::json!({ "root_dir": root }),
            })
            .unwrap();

        futures::executor::block_on(store.write_object(
            ObjectToWrite {
                object_key: "objects/sample.json".to_string(),
                content_type: "application/json".to_string(),
            },
            br#"{"ok":true}"#.to_vec(),
        ))
        .unwrap();
        let bytes = futures::executor::block_on(store.read_object("objects/sample.json")).unwrap();
        assert_eq!(bytes, br#"{"ok":true}"#);
    }

    #[test]
    fn filesystem_object_store_rejects_non_relative_keys() {
        let root = std::env::temp_dir().join("bitfield-object-store-invalid-key-test");
        let store =
            FilesystemObjectStore::new(FilesystemObjectStoreConfig { root_dir: root }).unwrap();

        assert!(store.object_path("../secret").is_err());
        assert!(store.object_path("/absolute").is_err());
        assert!(store.object_path("").is_err());
    }
}
