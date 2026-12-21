//! C++ (Itanium ABI) and Rust (legacy + v0) symbol and vtable demangling.

use cpp_demangle::{DemangleOptions, Symbol as CppSymbol};

/// Demangles a C++ (Itanium ABI) or Rust (legacy / v0) symbol name.
///
/// Returns `None` if the input is not a recognized mangled symbol or cannot be
/// cleanly parsed without inventing names.
pub fn demangle_symbol(name: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }

    // Try Rust mangling first (`_R...` v0 or `_ZN...17h<hash>E` legacy).
    if let Ok(demangled) = rustc_demangle::try_demangle(name) {
        let rendered = format!("{demangled:#}");
        if !rendered.is_empty() && rendered != name {
            return Some(rendered);
        }
    }

    // Itanium C++ ABI symbols start with `_Z` (or Mach-O `__Z`).
    if !name.starts_with("_Z") && !name.starts_with("__Z") {
        return None;
    }

    let symbol = CppSymbol::new(name).ok()?;
    let rendered = symbol.demangle(&DemangleOptions::new()).ok()?;
    if rendered.is_empty() || rendered == name {
        return None;
    }
    Some(rendered)
}

/// Demangles an Itanium C++ vtable symbol (`_ZTV...`) into its class/struct name.
///
/// Strips the `cpp_demangle` `{vtable(...)}` (or `vtable for `) wrapper and rejects
/// malformed, truncated, or non-vtable symbols by returning `None`.
pub fn demangle_vtable(name: &str) -> Option<String> {
    if !name.starts_with("_ZTV") {
        return None;
    }
    let symbol = CppSymbol::new(name).ok()?;
    let rendered = symbol.demangle(&DemangleOptions::new()).ok()?;
    let stripped = rendered
        .strip_prefix("{vtable(")
        .and_then(|s| s.strip_suffix(")}"))
        .or_else(|| rendered.strip_prefix("vtable for "))?
        .trim();
    if stripped.is_empty() {
        return None;
    }
    Some(stripped.to_string())
}

/// Checks whether a symbol name is an Itanium C++ runtime/ABI metadata symbol
/// (`_ZTV`, `_ZTI`, `_ZTS`, `_ZTT`, `_ZTC`, `_ZGV`).
pub fn is_cpp_runtime_symbol(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("_Z") else {
        return false;
    };
    rest.starts_with("TV")
        || rest.starts_with("TI")
        || rest.starts_with("TS")
        || rest.starts_with("TT")
        || rest.starts_with("TC")
        || rest.starts_with("GV")
}

/// Checks whether a symbol name looks like an Itanium C++ mangled symbol (`_Z[A-Z0-9]`).
pub fn is_itanium_mangled(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() >= 3
        && bytes[0] == b'_'
        && bytes[1] == b'Z'
        && (bytes[2].is_ascii_uppercase() || bytes[2].is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demangles_simple_and_templated_vtables() {
        assert_eq!(
            demangle_vtable("_ZTVN3app6WidgetE").as_deref(),
            Some("app::Widget")
        );
        assert_eq!(demangle_vtable("_ZTV6Widget").as_deref(), Some("Widget"));
        assert_eq!(
            demangle_vtable("_ZTVN2ns6HolderIiEE").as_deref(),
            Some("ns::Holder<int>")
        );
        assert_eq!(
            demangle_vtable("_ZTVN3app6SensorINS_6ConfigEEE").as_deref(),
            Some("app::Sensor<app::Config>")
        );
    }

    #[test]
    fn rejects_malformed_and_non_vtable_symbols() {
        assert_eq!(demangle_vtable("_ZTV999Bad"), None);
        assert_eq!(demangle_vtable("_ZTVBad"), None);
        assert_eq!(demangle_vtable("_ZTV"), None);
        assert_eq!(demangle_vtable("_ZTIN3app6WidgetE"), None);
        assert_eq!(demangle_vtable("plainSymbol"), None);
    }

    #[test]
    fn demangles_cpp_and_rust_symbols() {
        assert_eq!(
            demangle_symbol("_ZN2ns4funcEv").as_deref(),
            Some("ns::func()")
        );
        assert_eq!(
            demangle_symbol("_ZN2ns5nsVarE").as_deref(),
            Some("ns::nsVar")
        );
        // Rust v0 symbol
        assert_eq!(
            demangle_symbol("_RNvCs1234_7mycrate4main").as_deref(),
            Some("mycrate::main")
        );
        // Plain C symbol returns None
        assert_eq!(demangle_symbol("g_counter"), None);
        assert_eq!(demangle_symbol("_ZephyrState"), None);
    }
}
