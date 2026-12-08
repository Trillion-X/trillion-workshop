//! Paid access: who holds which paid access now (the fold) and the commerce
//! contract that turns server quotes and verified provider events into facts.
//! Blind to signing: effects arrive as rows `{effect_id, kind, subject, object,
//! material, source_event_ids}`; every product, provider and kind name is DATA.
pub mod contract;
pub mod effect;
pub mod fold;
