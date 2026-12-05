//! Fixed resident mapping slots; logical file offsets never get reused.
use std::ops::Index;
use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering};

use crate::MAX_SEGMENTS;

const EMPTY: usize = usize::MAX;
static ABSENT: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());

struct Slot {
    segment: AtomicUsize,
    base: AtomicPtr<u8>,
}

pub(crate) struct SegmentMappings {
    slots: Box<[Slot]>,
}

impl SegmentMappings {
    pub fn new() -> Self {
        Self {
            slots: (0..MAX_SEGMENTS)
                .map(|_| Slot {
                    segment: AtomicUsize::new(EMPTY),
                    base: AtomicPtr::new(std::ptr::null_mut()),
                })
                .collect(),
        }
    }

    pub fn available(&self, segment: usize) -> bool {
        let held = self.slots[segment % MAX_SEGMENTS]
            .segment
            .load(Ordering::Acquire);
        held == EMPTY || held == segment
    }

    pub fn contains(&self, segment: usize) -> bool {
        self.slots[segment % MAX_SEGMENTS]
            .segment
            .load(Ordering::Acquire)
            == segment
    }

    // Mutation is serialized by the mapping owner. A retired slot is reused
    // only after its old mapping has been released with no outstanding borrows.
    pub fn install(&self, segment: usize, base: *mut u8) {
        let slot = &self.slots[segment % MAX_SEGMENTS];
        assert!(self.available(segment));
        slot.base.store(base, Ordering::Release);
        slot.segment.store(segment, Ordering::Release);
    }

    pub fn retire(&self, segment: usize) {
        let slot = &self.slots[segment % MAX_SEGMENTS];
        assert_eq!(slot.segment.load(Ordering::Acquire), segment);
        slot.base.store(std::ptr::null_mut(), Ordering::Release);
        slot.segment.store(EMPTY, Ordering::Release);
    }

    pub fn ids(&self) -> impl Iterator<Item = usize> + '_ {
        self.slots
            .iter()
            .map(|slot| slot.segment.load(Ordering::Acquire))
            .filter(|id| *id != EMPTY)
    }

    pub fn next_at_or_after(&self, segment: usize) -> Option<usize> {
        self.ids().filter(|id| *id >= segment).min()
    }
}

impl Index<usize> for SegmentMappings {
    type Output = AtomicPtr<u8>;
    fn index(&self, segment: usize) -> &Self::Output {
        let slot = &self.slots[segment % MAX_SEGMENTS];
        if slot.segment.load(Ordering::Acquire) == segment {
            &slot.base
        } else {
            &ABSENT
        }
    }
}
