// src/account_files/span_repair.rs
//
// Purpose: `repair_span_page`: give back the span pages a finished file names that the store no longer holds, from
// proof the store still holds, so the file can be read again. A chunked file (`chunks-v1`, `pages-append-v1`) is read
// through its span pages (`paged_spans.rs`, `@namespace/spans`, keyed by the file's `span_set`). Without them, every read
// of it answers namespace_bytes_missing, though its chunk objects are still in the byte store. Found Dec 2 2026: 14
// `chunks-v1` files from Nov 20-22 2026 had no page 0. Each one's file record named an upload whose cancel had dropped the
// pages (`write_file_cancel` after the finish had already written the file record).
//
//   repair_span_page {name_or_identity, spans_from?}
//
// Where the spans come from (only proof, never a guess):
// - A file of one span: its one chunk is the whole file, so the chunk row keyed by the file's own identity (BLAKE3 of the
//   same bytes) is the span: ordinal 0, offset 0, the file's length.
// - A file of more spans: `spans_from`, the id of a finished upload of the same bytes (its `identity` is the file's, its
//   layout, span count and length are the file's) whose pages are all held. Its finish checked those spans against the
//   bytes' identity, so its spans are the file's spans in order. Chunks cut by content can not be put in order from the
//   chunk rows alone, so a file of more spans with no such upload is refused.
//
// Before any page is written, each span's chunk row must be held with the span's length, and one HEAD of its object in the
// byte store must answer that same size. A missing object or another size refuses the whole repair, and nothing is
// written. The pages are made by the code the writer uses (`paged_spans::empty_variable_page` and `append_variable`), so a
// repaired page is the page a normal write makes. Each page written is then read back through the reader's own check
// (`append_page_from_store`).
//
// Non-Negotiable Invariants:
// - A page the store holds is never replaced. A held page that is not the page the proof makes refuses the repair.
// - No byte of any object is read: HEAD only, one per span (B2 bills each byte it serves).
// - Only a file record that names a variable-length layout, a span set and its span count is repaired.
//
// AI Assistant Directive:
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it. Maintain and extend this detail.

use super::{
    paged_spans::{self, Span},
    text, AccountFiles, AccountFilesError, Answer, CHUNKS, SPANS, UPLOADS,
};
use crate::store::{Mutation, Record};
use serde_json::{json, Value};

impl AccountFiles {
    /// `repair_span_page`: write back each span page of `name_or_identity` that the store does not hold, from the proof above.
    /// Answers {identity, span_set, pages, repaired: [page ids], checked_objects}.
    pub fn repair_span_page(&mut self, name_or_identity: &str, spans_from: Option<&str>) -> Answer<Value> {
        self.check_current()?;
        let file = self.resolve(name_or_identity)?.file;
        let layout = text(&file.value, "span_layout")
            .filter(|layout| paged_spans::is_variable(layout))
            .ok_or(AccountFilesError::Invalid("only a file kept in chunks (chunks-v1 or pages-append-v1) has span pages to repair", crate::cause!()))?
            .to_owned();
        let set = text(&file.value, "span_set")
            .ok_or(AccountFilesError::Invalid("the file record names no span set", crate::cause!()))?
            .to_owned();
        let count = file.value.get("spans").and_then(Value::as_u64).filter(|count| *count > 0)
            .ok_or(AccountFilesError::Invalid("the file record names no spans", crate::cause!()))?;
        let total = file.value.get("byte_length").and_then(Value::as_u64)
            .ok_or(AccountFilesError::Invalid("the file record has no length", crate::cause!()))?;
        let pages = count.div_ceil(paged_spans::SPANS_PER_PAGE);
        let (mut missing, mut held) = (Vec::new(), Vec::new());
        for page in 0..pages {
            let id = paged_spans::page_id(&set, page);
            match self.held(SPANS, &id)? {
                (version, None) => missing.push((page, id, version)),
                (_, Some(record)) => held.push((page, record)),
            }
        }
        if missing.is_empty() {
            return Ok(json!({"identity": file.id, "span_set": set, "pages": pages, "repaired": [], "checked_objects": 0}));
        }
        let spans = self.proven_spans(&file, &layout, count, total, spans_from)?;
        for span in &spans {
            self.chunk_object_holds(span)?;
        }
        let built = variable_pages(&set, &layout, &spans)?;
        for (page, record) in &held {
            let same = paged_spans::parse_variable_page(&record.value, &set, *page).ok()
                == paged_spans::parse_variable_page(&built[*page as usize], &set, *page).ok();
            if !same {
                return Err(AccountFilesError::Invalid("a held span page of the file is not the page its spans make; nothing was repaired", crate::cause!()));
            }
        }
        for (page, id, version) in &missing {
            self.mutate(SPANS, Mutation {
                id: id.clone(), expected_version: *version, request_key: format!("span-repair:{id}:{version}"), deleted: false,
                value: built[*page as usize].clone(),
            })?;
        }
        for (page, _, _) in &missing {
            self.append_page_from_store(&set, count, total, *page)?;
        }
        Ok(json!({"identity": file.id, "span_set": set, "pages": pages,
            "repaired": missing.iter().map(|(_, id, _)| id.clone()).collect::<Vec<_>>(), "checked_objects": spans.len()}))
    }

    /// The file's spans in order, from the whole-file chunk row (one span) or from `spans_from`'s held pages (more spans).
    fn proven_spans(&self, file: &Record, layout: &str, count: u64, total: u64, spans_from: Option<&str>) -> Answer<Vec<Span>> {
        let Some(upload_id) = spans_from else {
            if count != 1 {
                return Err(AccountFilesError::Invalid(
                    "a file of more than one span is repaired only from spans_from, a finished upload of the same bytes whose pages are held",
                    crate::cause!()));
            }
            let chunk = self.get(CHUNKS, &file.id)?
                .ok_or(AccountFilesError::Invalid("no chunk row is kept under the file's identity", crate::cause!()))?;
            if chunk.value.get("byte_length").and_then(Value::as_u64) != Some(total) {
                return Err(AccountFilesError::Invalid("the chunk row under the file's identity is not the file's length", crate::cause!()));
            }
            return Ok(vec![Span { ordinal: 0, offset: 0, length: total, chunk: file.id.clone() }]);
        };
        let upload = self.get(UPLOADS, upload_id)?.ok_or(crate::cause!(AccountFilesError::NotFound))?;
        let proves = text(&upload.value, "status") == Some("finished")
            && text(&upload.value, "identity") == Some(file.id.as_str())
            && text(&upload.value, "span_layout") == Some(layout)
            && upload.value.get("span_count").and_then(Value::as_u64) == Some(count)
            && upload.value.get("byte_length").and_then(Value::as_u64) == Some(total);
        if !proves {
            return Err(AccountFilesError::Invalid(
                "spans_from is not a finished upload of the file's bytes in the file's layout, span count and length", crate::cause!()));
        }
        let mut spans = Vec::new();
        for page in 0..count.div_ceil(paged_spans::SPANS_PER_PAGE) {
            let (_, parsed) = self.append_page_from_store(upload_id, count, total, page)?;
            let joins_at = spans.last().map_or(0, |last: &Span| last.offset + last.length);
            if parsed.first().is_some_and(|first| first.offset != joins_at) {
                return Err(AccountFilesError::Invalid("spans_from's pages do not join", crate::cause!()));
            }
            spans.extend(parsed);
        }
        Ok(spans)
    }

    /// The span's chunk row is held with the span's length, and one HEAD of its object answers that size.
    fn chunk_object_holds(&self, span: &Span) -> Answer<()> {
        let chunk = self.get(CHUNKS, &span.chunk)?
            .ok_or(AccountFilesError::Invalid("a span's chunk row is not held; nothing was repaired", crate::cause!()))?;
        if chunk.value.get("byte_length").and_then(Value::as_u64) != Some(span.length) {
            return Err(AccountFilesError::Invalid("a span's chunk row is not the span's length; nothing was repaired", crate::cause!()));
        }
        let (origin, key) = text(&chunk.value, "origin").zip(text(&chunk.value, "key"))
            .ok_or(AccountFilesError::Invalid("a span's chunk row names no store or key", crate::cause!()))?;
        self.check_current()?;
        match self.objects.stat(origin, key).map_err(|error| AccountFilesError::Objects(error, crate::cause!()))? {
            Some(stat) if stat.length == span.length => Ok(()),
            Some(_) => Err(AccountFilesError::Invalid(
                "a chunk object's size in the byte store is not its span's length; nothing was repaired", crate::cause!())),
            None => Err(AccountFilesError::Invalid("the byte store holds no object for a span's chunk; nothing was repaired", crate::cause!())),
        }
    }
}

/// The pages of `spans` under `set`, made as the writer makes them (`write_variable_piece`): a page opens at its first span's
/// offset and takes each span by `append_variable`.
fn variable_pages(set: &str, layout: &str, spans: &[Span]) -> Answer<Vec<Value>> {
    let mut pages: Vec<Value> = Vec::new();
    for span in spans {
        let page = paged_spans::page_number(span.ordinal);
        if page as usize == pages.len() {
            pages.push(paged_spans::empty_variable_page(set, page, span.offset, layout));
        }
        if page as usize + 1 != pages.len() {
            return Err(AccountFilesError::Invalid("the spans are not in order", crate::cause!()));
        }
        let open = pages.last_mut().ok_or(AccountFilesError::Invalid("the spans are not in order", crate::cause!()))?;
        *open = paged_spans::append_variable(open, set, page, span.clone())
            .map_err(|error| AccountFilesError::Invalid("the spans do not make a page", error.cause()))?.0;
    }
    Ok(pages)
}
