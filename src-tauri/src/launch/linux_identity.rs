//! Linux comm can change after exec (Node sets it to MainThread).
use super::OsIdentity;
use std::fs;

fn start_ticks(stat: &str, pid: u32) -> Option<u64> {
    // Field 2 is parenthesized and can contain spaces, ')' and newlines.
    let (id, rest) = stat.split_once(" (")?;
    if id.parse::<u32>().ok()? != pid {
        return None;
    }
    let (_, fields) = rest.rsplit_once(") ")?;
    fields.split_ascii_whitespace().nth(22 - 3)?.parse().ok()
}

pub(super) fn read(pid: u32) -> Option<OsIdentity> {
    let stat = format!("/proc/{pid}/stat");
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    let boot = boot.trim();
    let ticks = start_ticks(&fs::read_to_string(&stat).ok()?, pid)?;
    let path = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    if boot.is_empty()
        || !path.is_absolute()
        || start_ticks(&fs::read_to_string(stat).ok()?, pid)? != ticks
    {
        return None;
    }
    Some(OsIdentity {
        exe_path: path.to_str()?.to_owned(),
        start_token: format!("linux:{boot}:{pid}:{ticks}"),
        created_at_ms: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_handles_unusual_names() {
        let line = "123 (foo) b\nar) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 456 23";
        assert_eq!(start_ticks(line, 123), Some(456));
        assert_eq!(start_ticks(line, 124), None);
        assert_eq!(start_ticks("123 (bad) R", 123), None);
    }

    #[test]
    fn live_kernel_identity_is_stable() {
        let pid = std::process::id();
        let identity = read(pid).unwrap();
        assert_eq!(
            std::path::Path::new(&identity.exe_path),
            std::env::current_exe().unwrap()
        );
        let probe = super::super::probe_process(pid);
        assert_eq!(probe.process_start_token, Some(identity.start_token));
    }
}
