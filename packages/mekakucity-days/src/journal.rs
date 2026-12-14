use sha2::{Digest, Sha256};

/// One journaled step of an invocation. Start entries (clock, timer_set, timer_clear, fetch) are
/// produced by JS calling an op; completion entries (timer_fire, fetch_result) are what the host
/// delivered into JS, in delivery order.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Entry {
    pub(crate) seq: u64,
    pub(crate) op: String,
    pub(crate) args_hash: String,
    pub(crate) result: Option<String>,
    pub(crate) blob: Vec<u8>,
}

pub(crate) fn hash_parts(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part);
    }
    hex(&hasher.finalize())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) enum Step {
    Replayed(Entry),
    /// The code is past the recorded journal; the caller computes the value and calls `append`.
    Live,
}

/// Matches what the code asks for against the recorded entries, then records new ones.
/// Entries share one sequence and one cursor, so replay is strictly in recorded order.
pub(crate) struct Journal {
    recorded: Vec<Entry>,
    cursor: usize,
    next_seq: u64,
    buffer: Vec<Entry>,
}

impl Journal {
    pub(crate) fn new(recorded: Vec<Entry>) -> Self {
        let next_seq = recorded.last().map_or(1, |entry| entry.seq + 1);
        Self { recorded, cursor: 0, next_seq, buffer: Vec::new() }
    }

    pub(crate) fn peek(&self) -> Option<&Entry> {
        self.recorded.get(self.cursor)
    }


    /// Consumes the next recorded entry if it is `op` with `args_hash`; otherwise the replay
    /// diverged from the recording and the invocation must fail.
    pub(crate) fn begin(&mut self, op: &str, args_hash: &str) -> Result<Step, String> {
        let Some(entry) = self.recorded.get(self.cursor) else {
            return Ok(Step::Live);
        };
        if entry.op != op {
            return Err(format!(
                "nondeterminism at seq {}: expected {}, got {}",
                entry.seq, entry.op, op
            ));
        }
        if entry.args_hash != args_hash {
            return Err(format!(
                "nondeterminism at seq {}: expected {}(args {}), got {}(args {})",
                entry.seq,
                entry.op,
                short(&entry.args_hash),
                op,
                short(args_hash)
            ));
        }
        self.cursor += 1;
        Ok(Step::Replayed(entry.clone()))
    }

    /// The recorded `fetch_result` for the intent at `intent_seq`, if the crash left one.
    pub(crate) fn recorded_fetch_result(&self, intent_seq: u64) -> Option<&Entry> {
        let key = intent_seq.to_string();
        self.recorded
            .iter()
            .find(|entry| entry.op == "fetch_result" && entry.args_hash == key)
    }

    /// The recorded entry `op` keyed by `key` (an intent's seq), if one exists anywhere in the recording.
    pub(crate) fn recorded(&self, op: &str, key: &str) -> Option<&Entry> {
        self.recorded.iter().find(|entry| entry.op == op && entry.args_hash == key)
    }

    pub(crate) fn append(
        &mut self,
        op: &str,
        args_hash: String,
        result: Option<String>,
        blob: Vec<u8>,
    ) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.buffer.push(Entry { seq, op: op.to_owned(), args_hash, result, blob });
        seq
    }

    pub(crate) fn take_buffer(&mut self) -> Vec<Entry> {
        std::mem::take(&mut self.buffer)
    }
}

fn short(hash: &str) -> &str {
    &hash[..hash.len().min(8)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(seq: u64, op: &str, hash: &str) -> Entry {
        Entry { seq, op: op.to_owned(), args_hash: hash.to_owned(), result: None, blob: Vec::new() }
    }

    // Regression guard: a replay that asks for a different op or different arguments than the
    // recording must stop with the documented message instead of returning a stale result.
    #[test]
    fn diverging_replay_reports_nondeterminism() {
        let mut journal = Journal::new(vec![entry(1, "clock", "h1"), entry(2, "fetch", "h2")]);
        assert!(matches!(journal.begin("clock", "h1"), Ok(Step::Replayed(_))));
        let error = journal.begin("timer_set", "h2").err().unwrap();
        assert_eq!(error, "nondeterminism at seq 2: expected fetch, got timer_set");
        let error = journal.begin("fetch", "other").err().unwrap();
        assert_eq!(error, "nondeterminism at seq 2: expected fetch(args h2), got fetch(args other)");
        assert!(matches!(journal.begin("fetch", "h2"), Ok(Step::Replayed(_))));
        assert!(matches!(journal.begin("clock", "h9"), Ok(Step::Live)));
        assert_eq!(journal.append("clock", "h9".into(), None, vec![]), 3);
    }
}
