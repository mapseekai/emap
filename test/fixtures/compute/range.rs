// rustc --target wasm32-unknown-unknown --crate-type cdylib -O range.rs -o range.wasm
// One owner and one immutable version per instance. Exports receive no host pointers.
use std::cell::RefCell;

#[repr(C)]
struct Entry {
    x: f64,
    y: f64,
    row: u32,
    padding: u32,
}

#[derive(Default)]
struct Session {
    entries: Vec<Entry>,
    hits: Vec<u32>,
    ready: bool,
}

thread_local! { static SESSION: RefCell<Session> = RefCell::default(); }

#[no_mangle]
pub extern "C" fn abi() -> u32 {
    if cfg!(incompatible_abi) { 2 } else { 1 }
}

#[no_mangle]
pub extern "C" fn reserve(version: u32, length: u32) -> usize {
    if version != abi() || length > (i32::MAX as u32 / 24) {
        return 0;
    }
    SESSION.with(|state| {
        let mut s = state.borrow_mut();
        if s.ready {
            return 0;
        }
        let n = length as usize;
        s.entries.resize_with(n, || Entry {
            x: 0.0,
            y: 0.0,
            row: 0,
            padding: 0,
        });
        s.entries.as_mut_ptr() as usize
    })
}

#[no_mangle]
pub extern "C" fn build(length: u32, rows: u32) -> bool {
    SESSION.with(|state| {
        let mut s = state.borrow_mut();
        if s.ready
            || s.entries.len() != length as usize
            || s.entries
                .iter()
                .any(|p| !p.x.is_finite() || !p.y.is_finite() || p.row >= rows)
        {
            return false;
        }
        s.entries.sort_unstable_by(|a, b| a.x.total_cmp(&b.x));
        s.ready = true;
        true
    })
}

#[no_mangle]
pub extern "C" fn query(x0: f64, y0: f64, x1: f64, y1: f64) -> i32 {
    SESSION.with(|state| {
        let mut slot = state.borrow_mut();
        let s = &mut *slot;
        if !s.ready || x0 > x1 || y0 > y1 || ![x0, y0, x1, y1].iter().all(|n| n.is_finite()) {
            return -1;
        }
        s.hits.clear();
        let start = s.entries.partition_point(|p| p.x < x0);
        for p in &s.entries[start..] {
            if p.x > x1 {
                break;
            }
            if p.y >= y0 && p.y <= y1 {
                s.hits.push(p.row);
            }
        }
        s.hits.sort_unstable();
        s.hits.dedup();
        s.hits.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn results() -> usize {
    SESSION.with(|state| state.borrow().hits.as_ptr() as usize)
}

#[no_mangle]
pub extern "C" fn allocated() -> usize {
    SESSION.with(|state| {
        let s = state.borrow();
        s.hits.capacity() * 4 + s.entries.capacity() * 24
    })
}

#[no_mangle]
pub extern "C" fn release() {
    SESSION.with(|state| *state.borrow_mut() = Session::default());
}
