//! Application-level settings (`settings.json`) and data directory resolution.
//!
//! Unlike `notes.json` (which can live in a user-chosen sync folder such as
//! OneDrive or Nutstore), `settings.json` always stays at the fixed
//! `app_data_dir()/settings.json` path and acts as the bootstrap pointer.

use crate::store::atomic_write_file;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub const SETTINGS_FILE_NAME: &str = "settings.json";
pub const ENV_DATA_DIR: &str = "MIAOMEMO_DATA_DIR";
pub const CLI_DATA_DIR_PREFIX: &str = "--user-data-dir=";

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default, alias = "custom_data_dir")]
    pub custom_data_dir: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataDirSource {
    EnvVar,
    CliArg,
    Settings,
    Default,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDataDir {
    pub path: PathBuf,
    pub source: DataDirSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationPlan {
    SameDirectory,
    UseExistingTargetNotes,
    CopyCurrentNotesToTarget,
}

fn clean_path_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn load_settings(path: &Path) -> Result<AppSettings, String> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(AppSettings::default());
        }
        Err(error) => {
            log::error!("Failed to read settings at {}: {error}", path.display());
            return Err(format!("读取配置文件失败（{}）：{error}", path.display()));
        }
    };
    if raw.trim().is_empty() {
        return Ok(AppSettings::default());
    }
    match serde_json::from_str::<AppSettings>(&raw) {
        Ok(mut settings) => {
            settings.custom_data_dir = settings
                .custom_data_dir
                .as_deref()
                .and_then(clean_path_str);
            Ok(settings)
        }
        Err(error) => {
            log::error!("Failed to parse settings at {}: {error}", path.display());
            Err(format!("解析配置文件失败（{}）：{error}", path.display()))
        }
    }
}

pub fn save_settings(path: &Path, settings: &AppSettings) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let normalized = AppSettings {
        custom_data_dir: settings
            .custom_data_dir
            .as_deref()
            .and_then(clean_path_str),
    };
    let content = serde_json::to_string_pretty(&normalized).map_err(io::Error::other)?;
    atomic_write_file(path, &content)
}

/// Resolves the active data directory with strict priority:
/// 1. `MIAOMEMO_DATA_DIR` environment variable
/// 2. `--user-data-dir=...` CLI argument
/// 3. `settings.custom_data_dir`
/// 4. `default_dir`
pub fn resolve_data_dir_with<I, S>(
    env_val: Option<&str>,
    args: I,
    settings: &AppSettings,
    default_dir: PathBuf,
) -> ResolvedDataDir
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    if let Some(custom) = env_val.and_then(clean_path_str) {
        return ResolvedDataDir {
            path: PathBuf::from(custom),
            source: DataDirSource::EnvVar,
        };
    }

    for arg in args {
        if let Some(raw) = arg.as_ref().strip_prefix(CLI_DATA_DIR_PREFIX) {
            if let Some(custom) = clean_path_str(raw) {
                return ResolvedDataDir {
                    path: PathBuf::from(custom),
                    source: DataDirSource::CliArg,
                };
            }
        }
    }

    if let Some(custom) = settings.custom_data_dir.as_deref().and_then(clean_path_str) {
        return ResolvedDataDir {
            path: PathBuf::from(custom),
            source: DataDirSource::Settings,
        };
    }

    ResolvedDataDir {
        path: default_dir,
        source: DataDirSource::Default,
    }
}

/// Verifies that `dir` can be created and written to by creating and removing
/// a temporary probe file inside it.
pub fn probe_dir_writable(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let probe_path = dir.join(format!(".miaomemo-probe-{}.tmp", Uuid::new_v4().simple()));
    let write_result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe_path)?;
        file.write_all(b"ok")?;
        file.sync_all()?;
        Ok(())
    })();
    let _ = fs::remove_file(&probe_path);
    write_result
}

fn same_directory(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

/// Plans migration from `current_dir` to `target_dir` without ever overwriting
/// an existing `notes.json` in `target_dir`.
pub fn plan_data_dir_migration(current_dir: &Path, target_dir: &Path) -> MigrationPlan {
    if same_directory(current_dir, target_dir) {
        return MigrationPlan::SameDirectory;
    }
    if target_dir.join("notes.json").exists() {
        MigrationPlan::UseExistingTargetNotes
    } else {
        MigrationPlan::CopyCurrentNotesToTarget
    }
}

/// Atomically publishes a temporary file to `target` without overwriting if
/// `target` already exists. Cleans up `tmp_path` in all paths.
fn publish_file_no_overwrite(tmp_path: &Path, target: &Path) -> io::Result<()> {
    match fs::hard_link(tmp_path, target) {
        Ok(()) => {
            let _ = fs::remove_file(tmp_path);
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(tmp_path);
            Err(io::Error::new(
                ErrorKind::AlreadyExists,
                "target notes.json already exists",
            ))
        }
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::Unsupported | ErrorKind::PermissionDenied
            ) =>
        {
            if target.exists() {
                let _ = fs::remove_file(tmp_path);
                return Err(io::Error::new(
                    ErrorKind::AlreadyExists,
                    "target notes.json already exists",
                ));
            }
            if let Err(rename_err) = fs::rename(tmp_path, target) {
                let _ = fs::remove_file(tmp_path);
                return Err(rename_err);
            }
            Ok(())
        }
        Err(error) => {
            let _ = fs::remove_file(tmp_path);
            Err(error)
        }
    }
}

/// Copies `current_dir/notes.json` to `target_dir/notes.json` via a synced
/// temporary file and non-overwriting publish. Keeps the source file intact
/// as a safety backup and never leaves a partial `notes.json` on failure.
pub fn copy_notes_if_target_missing(current_dir: &Path, target_dir: &Path) -> io::Result<bool> {
    let source = current_dir.join("notes.json");
    let target = target_dir.join("notes.json");
    if target.exists() {
        return Err(io::Error::new(
            ErrorKind::AlreadyExists,
            "target notes.json already exists",
        ));
    }
    let bytes = match fs::read(&source) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };

    fs::create_dir_all(target_dir)?;
    let tmp_path = target_dir.join(format!(".notes.json.migrate-{}.tmp", Uuid::new_v4().simple()));
    let write_res = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }

    publish_file_no_overwrite(&tmp_path, &target)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("miao-settings-test-{}", Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn missing_or_empty_settings_loads_default_and_invalid_returns_error() {
        let temp = TempDir::new();
        let path = temp.0.join(SETTINGS_FILE_NAME);

        assert_eq!(load_settings(&path).unwrap(), AppSettings::default());

        fs::write(&path, "   \n").unwrap();
        assert_eq!(load_settings(&path).unwrap(), AppSettings::default());

        fs::write(&path, "{}").unwrap();
        assert_eq!(load_settings(&path).unwrap(), AppSettings::default());

        // Malformed JSON or unreadable directory must return Err rather than silently
        // falling back to default directory.
        fs::write(&path, "{not valid json").unwrap();
        assert!(load_settings(&path).is_err());

        let dir_as_file = temp.0.join("dir-settings");
        fs::create_dir_all(&dir_as_file).unwrap();
        assert!(load_settings(&dir_as_file).is_err());
    }

    #[test]
    fn settings_atomic_save_and_reload_roundtrip() {
        let temp = TempDir::new();
        let path = temp.0.join("nested").join(SETTINGS_FILE_NAME);

        let initial = AppSettings {
            custom_data_dir: Some("  \"D:\\Sync\\MiaoMemo\"  ".to_string()),
        };
        save_settings(&path, &initial).unwrap();
        assert!(path.exists());
        assert!(!path.with_file_name("settings.json.tmp").exists());

        let loaded = load_settings(&path).unwrap();
        assert_eq!(
            loaded,
            AppSettings {
                custom_data_dir: Some("D:\\Sync\\MiaoMemo".to_string())
            }
        );
    }

    #[test]
    fn data_dir_resolution_respects_four_level_priority() {
        let settings = AppSettings {
            custom_data_dir: Some("/from/settings".to_string()),
        };
        let default_dir = PathBuf::from("/from/default");

        // 1. env > cli > settings > default
        let r1 = resolve_data_dir_with(
            Some("\"/from/env\""),
            ["--user-data-dir=/from/cli"],
            &settings,
            default_dir.clone(),
        );
        assert_eq!(r1.source, DataDirSource::EnvVar);
        assert_eq!(r1.path, PathBuf::from("/from/env"));

        // 2. cli > settings > default (blank env ignored)
        let r2 = resolve_data_dir_with(
            Some("  "),
            ["app.exe", "--user-data-dir=\"/from/cli\""],
            &settings,
            default_dir.clone(),
        );
        assert_eq!(r2.source, DataDirSource::CliArg);
        assert_eq!(r2.path, PathBuf::from("/from/cli"));

        // 3. settings > default
        let r3 = resolve_data_dir_with(
            None,
            ["app.exe", "--user-data-dir=  "],
            &settings,
            default_dir.clone(),
        );
        assert_eq!(r3.source, DataDirSource::Settings);
        assert_eq!(r3.path, PathBuf::from("/from/settings"));

        // 4. default
        let r4 = resolve_data_dir_with(
            None,
            ["app.exe"],
            &AppSettings::default(),
            default_dir.clone(),
        );
        assert_eq!(r4.source, DataDirSource::Default);
        assert_eq!(r4.path, default_dir);
    }

    #[test]
    fn probe_dir_writable_succeeds_on_writable_dir_and_cleans_up() {
        let temp = TempDir::new();
        let target = temp.0.join("sync-folder");
        probe_dir_writable(&target).unwrap();
        assert!(target.is_dir());
        let entries: Vec<_> = fs::read_dir(&target).unwrap().collect();
        assert!(entries.is_empty(), "probe file must be removed");

        // A regular file path cannot be used as a directory.
        let file_blocker = temp.0.join("not-a-dir");
        fs::write(&file_blocker, "x").unwrap();
        assert!(probe_dir_writable(&file_blocker).is_err());
    }

    #[test]
    fn migration_plan_and_copy_never_overwrite_existing_target_notes() {
        let temp = TempDir::new();
        let current = temp.0.join("current");
        let empty_target = temp.0.join("empty_target");
        let populated_target = temp.0.join("populated_target");
        fs::create_dir_all(&current).unwrap();
        fs::create_dir_all(&empty_target).unwrap();
        fs::create_dir_all(&populated_target).unwrap();

        fs::write(current.join("notes.json"), r#"{"notes":[{"id":"local"}]}"#).unwrap();
        fs::write(
            populated_target.join("notes.json"),
            r#"{"notes":[{"id":"cloud"}]}"#,
        )
        .unwrap();

        assert_eq!(
            plan_data_dir_migration(&current, &current),
            MigrationPlan::SameDirectory
        );
        assert_eq!(
            plan_data_dir_migration(&current, &populated_target),
            MigrationPlan::UseExistingTargetNotes
        );
        assert_eq!(
            plan_data_dir_migration(&current, &empty_target),
            MigrationPlan::CopyCurrentNotesToTarget
        );

        // Copying to populated target is refused without overwriting cloud data.
        let err = copy_notes_if_target_missing(&current, &populated_target).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert!(fs::read_to_string(populated_target.join("notes.json"))
            .unwrap()
            .contains("cloud"));

        // Copying to empty target succeeds, leaves no tmp files, and preserves source backup.
        assert!(copy_notes_if_target_missing(&current, &empty_target).unwrap());
        assert!(fs::read_to_string(empty_target.join("notes.json"))
            .unwrap()
            .contains("local"));
        assert!(current.join("notes.json").exists());
        let leftovers: Vec<_> = fs::read_dir(&empty_target)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "migration temp files must be cleaned up");

        // Publishing when target was created concurrently refuses overwrite and cleans tmp.
        let race_target = temp.0.join("race_target");
        fs::create_dir_all(&race_target).unwrap();
        let tmp_race = race_target.join(".notes.json.migrate-test.tmp");
        fs::write(&tmp_race, "partial").unwrap();
        fs::write(race_target.join("notes.json"), "existing").unwrap();
        let race_err = publish_file_no_overwrite(&tmp_race, &race_target.join("notes.json")).unwrap_err();
        assert_eq!(race_err.kind(), ErrorKind::AlreadyExists);
        assert!(!tmp_race.exists());
        assert_eq!(
            fs::read_to_string(race_target.join("notes.json")).unwrap(),
            "existing"
        );
    }
}
