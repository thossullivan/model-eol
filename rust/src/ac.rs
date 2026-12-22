use std::collections::VecDeque;

// Complete-DFA Aho-Corasick automaton with alphabet compression and zero external crates.
pub struct AhoCorasick {
    byte_to_class: [u8; 256],
    stride: usize,
    trans: Vec<u32>,
    out_head: Vec<u32>,
    dict_link: Vec<u32>,
    out_pat: Vec<u32>,
    out_next: Vec<u32>,
    pattern_lens: Vec<usize>,
    ascii_case_insensitive: bool,
}

const NONE: u32 = u32::MAX;

impl AhoCorasick {
    pub fn build<S: AsRef<[u8]>>(patterns: &[S], ascii_case_insensitive: bool) -> Self {
        let mut byte_to_class = [0u8; 256];
        let mut next_class = 1u8;

        for pat in patterns {
            for &raw_b in pat.as_ref() {
                let b = if ascii_case_insensitive {
                    raw_b.to_ascii_lowercase()
                } else {
                    raw_b
                };
                if byte_to_class[b as usize] == 0 {
                    byte_to_class[b as usize] = next_class;
                    next_class = next_class.saturating_add(1);
                }
            }
        }
        if ascii_case_insensitive {
            for upper in b'A'..=b'Z' {
                byte_to_class[upper as usize] = byte_to_class[upper.to_ascii_lowercase() as usize];
            }
        }

        let stride = next_class as usize;
        let mut trans: Vec<u32> = vec![0; stride];
        let mut out_head: Vec<u32> = vec![NONE];
        let mut out_pat: Vec<u32> = Vec::new();
        let mut out_next: Vec<u32> = Vec::new();
        let mut pattern_lens: Vec<usize> = Vec::with_capacity(patterns.len());

        for (pat_idx, pat) in patterns.iter().enumerate() {
            let bytes = pat.as_ref();
            pattern_lens.push(bytes.len());
            if bytes.is_empty() {
                continue;
            }
            let mut state = 0usize;
            for &raw_b in bytes {
                let c = byte_to_class[raw_b as usize] as usize;
                let next_state = trans[state * stride + c];
                if next_state == 0 {
                    let created = (trans.len() / stride) as u32;
                    trans.resize(trans.len() + stride, 0);
                    out_head.push(NONE);
                    trans[state * stride + c] = created;
                    state = created as usize;
                } else {
                    state = next_state as usize;
                }
            }
            let node_idx = out_pat.len() as u32;
            out_pat.push(pat_idx as u32);
            out_next.push(out_head[state]);
            out_head[state] = node_idx;
        }

        let num_states = out_head.len();
        let mut fail: Vec<u32> = vec![0; num_states];
        let mut dict_link: Vec<u32> = vec![0; num_states];
        let mut queue: VecDeque<usize> = VecDeque::new();

        for c in 0..stride {
            let child = trans[c] as usize;
            if child != 0 {
                fail[child] = 0;
                dict_link[child] = 0;
                queue.push_back(child);
            }
        }

        while let Some(u) = queue.pop_front() {
            let fu = fail[u] as usize;
            dict_link[u] = if out_head[fu] != NONE {
                fu as u32
            } else {
                dict_link[fu]
            };

            let base_u = u * stride;
            let base_f = fu * stride;
            for c in 0..stride {
                let v = trans[base_u + c] as usize;
                if v != 0 {
                    let fv = trans[base_f + c];
                    fail[v] = fv;
                    queue.push_back(v);
                } else {
                    trans[base_u + c] = trans[base_f + c];
                }
            }
        }

        Self {
            byte_to_class,
            stride,
            trans,
            out_head,
            dict_link,
            out_pat,
            out_next,
            pattern_lens,
            ascii_case_insensitive,
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.pattern_lens.is_empty()
    }

    pub fn is_match(&self, haystack: &[u8]) -> bool {
        if self.is_empty() {
            return false;
        }
        let mut state = 0usize;
        for &b in haystack {
            let c = self.byte_to_class[b as usize] as usize;
            state = self.trans[state * self.stride + c] as usize;
            if self.out_head[state] != NONE || self.dict_link[state] != 0 {
                return true;
            }
        }
        false
    }

    pub fn find_overlapping<F: FnMut(usize, usize, usize)>(&self, haystack: &[u8], mut on_match: F) {
        if self.is_empty() {
            return;
        }
        let mut state = 0usize;
        for (i, &b) in haystack.iter().enumerate() {
            let c = self.byte_to_class[b as usize] as usize;
            state = self.trans[state * self.stride + c] as usize;
            let mut cur = state;
            while cur != 0 {
                let mut head = self.out_head[cur];
                while head != NONE {
                    let pat_idx = self.out_pat[head as usize] as usize;
                    let end = i + 1;
                    let start = end - self.pattern_lens[pat_idx];
                    on_match(start, end, pat_idx);
                    head = self.out_next[head as usize];
                }
                cur = self.dict_link[cur] as usize;
            }
        }
    }

    #[allow(dead_code)]
    pub fn is_ascii_case_insensitive(&self) -> bool {
        self.ascii_case_insensitive
    }
}
