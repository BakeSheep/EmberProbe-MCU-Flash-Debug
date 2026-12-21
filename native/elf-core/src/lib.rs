//! Shared ELF, DWARF, Intel HEX, and C++/Rust demangling backend for EmberProbe.
//!
//! Used natively by `emberprobe-probe-rs` and compiled to WebAssembly by `emberprobe-elf-wasm`.

#[cfg(feature = "elf")]
pub mod elf;

#[cfg(feature = "ihex")]
pub mod hex;

#[cfg(feature = "demangle")]
pub mod demangle;

#[cfg(feature = "dwarf")]
pub mod dwarf;
