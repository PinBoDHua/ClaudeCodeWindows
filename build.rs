fn main() {
    println!("cargo:rerun-if-changed=assets/claude-code-studio.ico");
    println!("cargo:rerun-if-changed=assets/claude-code-studio.rc");

    // The Windows resource is only meaningful for Windows builds. Keeping this
    // conditional allows the crate to remain buildable on other host targets.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let out_dir = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR is set"));
    let out_file = out_dir.join("claude-code-studio.res");
    let manifest_dir = std::path::PathBuf::from(
        std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set"),
    );
    let assets_dir = manifest_dir.join("assets");

    let rc_program = find_rc_program();

    // `rc.exe` ships with the Windows SDK and is available in normal Rust/MSVC
    // build environments. Passing the resulting .res file to the linker keeps
    // the build dependency-free while embedding the shell icon in the PE file.
    let status = std::process::Command::new(rc_program)
        .arg("/nologo")
        .arg(format!("/fo{}", out_file.display()))
        .arg("claude-code-studio.rc")
        .current_dir(assets_dir)
        .status()
        .expect("Windows SDK rc.exe is required to embed the application icon");
    assert!(
        status.success(),
        "rc.exe failed while compiling Windows resources"
    );
    println!("cargo:rustc-link-arg={}", out_file.display());
}

fn find_rc_program() -> std::path::PathBuf {
    if let Ok(path) = std::env::var("RC") {
        return path.into();
    }
    if let Ok(output) = std::process::Command::new("where.exe")
        .arg("rc.exe")
        .output()
    {
        if output.status.success() {
            if let Some(path) = String::from_utf8_lossy(&output.stdout).lines().next() {
                if !path.trim().is_empty() {
                    return path.trim().into();
                }
            }
        }
    }

    // The SDK is commonly installed under this root even when its bin folder
    // has not been added to PATH (for example in a plain PowerShell session).
    let sdk_root = std::path::PathBuf::from(r"C:\Program Files (x86)\Windows Kits\10\bin");
    if let Ok(entries) = std::fs::read_dir(&sdk_root) {
        let mut versions = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect::<Vec<_>>();
        versions.sort();
        for version in versions.into_iter().rev() {
            let candidate = version.join("x64").join("rc.exe");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    "rc.exe".into()
}
