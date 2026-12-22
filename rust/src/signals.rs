use crate::ac::AhoCorasick;

#[derive(Clone, Debug)]
pub struct SignalMatch {
    pub usage: &'static str,
    pub provider: &'static str,
    pub evidence: &'static str,
    pub matched: String,
}

#[derive(Clone, Copy)]
pub struct SignalMeta {
    pub usage: &'static str,
    pub provider: &'static str,
    pub evidence: &'static str,
}

pub const SIGNAL_COUNT: usize = 13;

pub const SIGNALS: [SignalMeta; SIGNAL_COUNT] = [
    SignalMeta {
        usage: "direct-api",
        provider: "openai",
        evidence: "OpenAI direct SDK/API or BAML provider",
    },
    SignalMeta {
        usage: "direct-api",
        provider: "anthropic",
        evidence: "Anthropic direct SDK/API or BAML provider",
    },
    SignalMeta {
        usage: "direct-api",
        provider: "google-gemini",
        evidence: "Gemini direct SDK/API or BAML provider",
    },
    SignalMeta {
        usage: "direct-api",
        provider: "mistral",
        evidence: "Mistral direct SDK/API or BAML provider",
    },
    SignalMeta {
        usage: "direct-api",
        provider: "cohere",
        evidence: "Cohere direct SDK/API or BAML provider",
    },
    SignalMeta {
        usage: "direct-api",
        provider: "xai",
        evidence: "xAI direct SDK/API or BAML provider",
    },
    SignalMeta {
        usage: "cloud-provider",
        provider: "azure-ai-foundry",
        evidence: "Azure Foundry/OpenAI deployment reference",
    },
    SignalMeta {
        usage: "cloud-provider",
        provider: "aws-bedrock",
        evidence: "Amazon Bedrock reference",
    },
    SignalMeta {
        usage: "cloud-provider",
        provider: "vertex-ai",
        evidence: "Vertex AI reference",
    },
    SignalMeta {
        usage: "gateway",
        provider: "openrouter",
        evidence: "OpenRouter gateway reference",
    },
    SignalMeta {
        usage: "gateway",
        provider: "litellm",
        evidence: "LiteLLM gateway reference",
    },
    SignalMeta {
        usage: "gateway",
        provider: "portkey",
        evidence: "Portkey gateway reference",
    },
    SignalMeta {
        usage: "gateway",
        provider: "ai-gateway",
        evidence: "AI gateway reference",
    },
];

// Each trigger maps a case-insensitive literal anchor to its signal index (0..13).
const TRIGGERS: &[(&[u8], u8)] = &[
    (b"openai_api_key", 0),
    (b"api.openai.com", 0),
    (b"openai", 0),
    (b"anthropic_api_key", 1),
    (b"api.anthropic.com", 1),
    (b"anthropic", 1),
    (b"gemini_api_key", 2),
    (b"google_api_key", 2),
    (b"generativelanguage.googleapis.com", 2),
    (b"@google/genai", 2),
    (b"google-generativeai", 2),
    (b"googlegenerativeai", 2),
    (b"google-ai", 2),
    (b"mistral", 3),
    (b"cohere", 4),
    (b"xai", 5),
    (b"api.x.ai", 5),
    (b"azure", 6),
    (b"bedrock", 7),
    (b"invokemodel", 7),
    (b"invoke_model", 7),
    (b"vertex", 8),
    (b"google_cloud_project", 8),
    (b"aiplatform", 8),
    (b"predictions", 8),
    (b"predictionserviceclient", 8),
    (b"publishers/google/models", 8),
    (b"openrouter", 9),
    (b"litellm", 10),
    (b"portkey", 11),
    (b"ai_gateway", 12),
    (b"vercel ai gateway", 12),
    (b"ai-gateway", 12),
];

pub struct SignalMatcher {
    trigger_ac: AhoCorasick,
}

impl SignalMatcher {
    pub fn new() -> Self {
        let pats: Vec<&[u8]> = TRIGGERS.iter().map(|(p, _)| *p).collect();
        Self {
            trigger_ac: AhoCorasick::build(&pats, true),
        }
    }

    pub fn file_signal_mask(&self, bytes: &[u8]) -> u16 {
        let mut mask = 0u16;
        self.trigger_ac.find_overlapping(bytes, |_, _, pat_idx| {
            mask |= 1u16 << TRIGGERS[pat_idx].1;
        });
        mask
    }

    pub fn for_each_trigger_hit<F: FnMut(usize, u8)>(&self, bytes: &[u8], mut on_hit: F) {
        self.trigger_ac.find_overlapping(bytes, |start, _, pat_idx| {
            on_hit(start, TRIGGERS[pat_idx].1);
        });
    }

    pub fn find_signals_in_line(&self, line: &str, allowed_mask: u16) -> Vec<SignalMatch> {
        let mut out = Vec::new();
        if allowed_mask == 0 {
            return out;
        }
        let bytes = line.as_bytes();
        let line_mask = self.file_signal_mask(bytes) & allowed_mask;
        if line_mask == 0 {
            return out;
        }
        for idx in 0..SIGNAL_COUNT {
            if (line_mask & (1u16 << idx)) == 0 {
                continue;
            }
            if let Some((start, end)) = match_signal_in_line(idx, bytes) {
                let meta = SIGNALS[idx];
                out.push(SignalMatch {
                    usage: meta.usage,
                    provider: meta.provider,
                    evidence: meta.evidence,
                    matched: line[start..end].to_string(),
                });
            }
        }
        out
    }
}

#[inline]
pub fn is_js_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
pub fn is_word_boundary(bytes: &[u8], pos: usize) -> bool {
    let left = pos > 0 && is_js_word(bytes[pos - 1]);
    let right = pos < bytes.len() && is_js_word(bytes[pos]);
    left != right
}

#[inline]
fn is_js_space_at(bytes: &[u8], pos: usize) -> Option<usize> {
    let b = *bytes.get(pos)?;
    if matches!(b, b' ' | b'\t' | b'\r' | 0x0b | 0x0c) {
        return Some(1);
    }
    if b >= 0x80 {
        let s = std::str::from_utf8(&bytes[pos..]).ok()?;
        let ch = s.chars().next()?;
        if ch.is_whitespace() || ch == '\u{feff}' {
            return Some(ch.len_utf8());
        }
    }
    None
}

#[inline]
fn skip_ws1(bytes: &[u8], mut pos: usize) -> Option<usize> {
    let first = is_js_space_at(bytes, pos)?;
    pos += first;
    while let Some(step) = is_js_space_at(bytes, pos) {
        pos += step;
    }
    Some(pos)
}

#[inline]
fn skip_ws0(bytes: &[u8], mut pos: usize) -> usize {
    while let Some(step) = is_js_space_at(bytes, pos) {
        pos += step;
    }
    pos
}

#[inline]
fn starts_ci(bytes: &[u8], pos: usize, lit: &[u8]) -> Option<usize> {
    let end = pos + lit.len();
    if end <= bytes.len() && bytes[pos..end].eq_ignore_ascii_case(lit) {
        Some(end)
    } else {
        None
    }
}

#[inline]
fn starts_exact(bytes: &[u8], pos: usize, lit: &[u8]) -> Option<usize> {
    let end = pos + lit.len();
    if end <= bytes.len() && &bytes[pos..end] == lit {
        Some(end)
    } else {
        None
    }
}

#[inline]
fn match_provider_ci(bytes: &[u8], pos: usize, name: &[u8]) -> Option<usize> {
    let p = starts_ci(bytes, pos, b"provider")?;
    let p = skip_ws1(bytes, p)?;
    let p = if matches!(bytes.get(p), Some(b'\'' | b'"')) {
        p + 1
    } else {
        p
    };
    let end = starts_ci(bytes, p, name)?;
    if is_word_boundary(bytes, end) {
        Some(end)
    } else {
        None
    }
}

#[inline]
fn match_provider_exact(bytes: &[u8], pos: usize, name: &[u8]) -> Option<usize> {
    let p = starts_exact(bytes, pos, b"provider")?;
    let p = skip_ws1(bytes, p)?;
    let p = if matches!(bytes.get(p), Some(b'\'' | b'"')) {
        p + 1
    } else {
        p
    };
    let end = starts_exact(bytes, p, name)?;
    if is_word_boundary(bytes, end) {
        Some(end)
    } else {
        None
    }
}

#[inline]
fn match_from_import_ci(bytes: &[u8], pos: usize, pkg: &[u8]) -> Option<usize> {
    let p = starts_ci(bytes, pos, b"from")?;
    let p = skip_ws1(bytes, p)?;
    let p = starts_ci(bytes, p, pkg)?;
    let p = skip_ws1(bytes, p)?;
    starts_ci(bytes, p, b"import")
}

#[inline]
fn match_import_from_ci(bytes: &[u8], pos: usize, sym: &[u8], pkg: &[u8]) -> Option<usize> {
    let p = starts_ci(bytes, pos, b"import")?;
    let p = skip_ws1(bytes, p)?;
    let p = starts_ci(bytes, p, sym)?;
    let p = skip_ws1(bytes, p)?;
    let p = starts_ci(bytes, p, b"from")?;
    let p = skip_ws1(bytes, p)?;
    if !matches!(bytes.get(p), Some(b'\'' | b'"')) {
        return None;
    }
    let p = starts_ci(bytes, p + 1, pkg)?;
    if matches!(bytes.get(p), Some(b'\'' | b'"')) {
        Some(p + 1)
    } else {
        None
    }
}

#[inline]
fn match_new_call_ci(bytes: &[u8], pos: usize, ctor: &[u8]) -> Option<usize> {
    let p = starts_ci(bytes, pos, b"new")?;
    let p = skip_ws1(bytes, p)?;
    let p = starts_ci(bytes, p, ctor)?;
    let p = skip_ws0(bytes, p);
    if bytes.get(p) == Some(&b'(') {
        Some(p + 1)
    } else {
        None
    }
}

#[inline]
fn match_require_ci(bytes: &[u8], pos: usize, pkg: &[u8]) -> Option<usize> {
    let p = starts_ci(bytes, pos, b"require(")?;
    if !matches!(bytes.get(p), Some(b'\'' | b'"')) {
        return None;
    }
    let p = starts_ci(bytes, p + 1, pkg)?;
    if !matches!(bytes.get(p), Some(b'\'' | b'"')) {
        return None;
    }
    if bytes.get(p + 1) == Some(&b')') {
        Some(p + 2)
    } else {
        None
    }
}

// Evaluates the exact leftmost match of signal `idx` in `bytes`, matching JS RegExp semantics.
fn match_signal_in_line(idx: usize, bytes: &[u8]) -> Option<(usize, usize)> {
    let n = bytes.len();
    for pos in 0..n {
        if !is_word_boundary(bytes, pos) {
            continue;
        }
        let end = match idx {
            // openai: no trailing \b
            0 => starts_ci(bytes, pos, b"OPENAI_API_KEY")
                .or_else(|| starts_ci(bytes, pos, b"api.openai.com"))
                .or_else(|| match_from_import_ci(bytes, pos, b"openai"))
                .or_else(|| match_import_from_ci(bytes, pos, b"OpenAI", b"openai"))
                .or_else(|| match_require_ci(bytes, pos, b"openai"))
                .or_else(|| match_new_call_ci(bytes, pos, b"OpenAI"))
                .or_else(|| match_provider_ci(bytes, pos, b"openai")),
            // anthropic: no trailing \b
            1 => starts_ci(bytes, pos, b"ANTHROPIC_API_KEY")
                .or_else(|| starts_ci(bytes, pos, b"api.anthropic.com"))
                .or_else(|| starts_ci(bytes, pos, b"@anthropic-ai/sdk"))
                .or_else(|| match_from_import_ci(bytes, pos, b"anthropic"))
                .or_else(|| match_import_from_ci(bytes, pos, b"Anthropic", b"@anthropic-ai/sdk"))
                .or_else(|| match_new_call_ci(bytes, pos, b"Anthropic"))
                .or_else(|| match_provider_ci(bytes, pos, b"anthropic")),
            // google-gemini: trailing \b
            2 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"GEMINI_API_KEY"),
                starts_ci(bytes, pos, b"GOOGLE_API_KEY"),
                starts_ci(bytes, pos, b"generativelanguage.googleapis.com"),
                starts_ci(bytes, pos, b"@google/genai"),
                starts_ci(bytes, pos, b"google-generativeai"),
                starts_ci(bytes, pos, b"GoogleGenerativeAI"),
                match_provider_ci(bytes, pos, b"google-ai"),
            ]),
            // mistral: trailing \b
            3 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"MISTRAL_API_KEY"),
                starts_ci(bytes, pos, b"api.mistral.ai"),
                starts_ci(bytes, pos, b"@mistralai/mistralai"),
                match_from_import_ci(bytes, pos, b"mistralai"),
                starts_ci(bytes, pos, b"MistralClient"),
                match_provider_ci(bytes, pos, b"mistral"),
            ]),
            // cohere: trailing \b
            4 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"COHERE_API_KEY"),
                starts_ci(bytes, pos, b"api.cohere.ai"),
                match_from_import_ci(bytes, pos, b"cohere"),
                match_new_call_ci(bytes, pos, b"CohereClient"),
                match_provider_ci(bytes, pos, b"cohere"),
            ]),
            // xai: trailing \b
            5 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"XAI_API_KEY"),
                starts_ci(bytes, pos, b"api.x.ai"),
                match_provider_ci(bytes, pos, b"xai"),
            ]),
            // azure-ai-foundry: trailing \b
            6 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"AZURE_OPENAI"),
                starts_ci(bytes, pos, b"AzureOpenAI"),
                starts_ci(bytes, pos, b"@azure/openai"),
                starts_ci(bytes, pos, b"azure.ai.openai"),
                starts_ci(bytes, pos, b"azure-ai-foundry"),
                starts_ci(bytes, pos, b"AZURE_AI"),
                match_provider_ci(bytes, pos, b"azure-openai"),
            ]),
            // aws-bedrock: trailing \b
            7 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"BEDROCK_MODEL_ID"),
                starts_ci(bytes, pos, b"bedrock-runtime"),
                starts_ci(bytes, pos, b"BedrockRuntime"),
                starts_ci(bytes, pos, b"InvokeModel"),
                starts_ci(bytes, pos, b"invoke_model"),
                starts_ci(bytes, pos, b"amazon.bedrock"),
                match_provider_ci(bytes, pos, b"aws-bedrock"),
            ]),
            // vertex-ai: trailing \b
            8 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"VERTEX_AI"),
                starts_ci(bytes, pos, b"GOOGLE_CLOUD_PROJECT"),
                starts_ci(bytes, pos, b"aiplatform"),
                starts_ci(bytes, pos, b"vertexai"),
                starts_ci(bytes, pos, b"VertexAI"),
                starts_ci(bytes, pos, b"PredictionServiceClient"),
                starts_ci(bytes, pos, b"publishers/google/models"),
                match_provider_ci(bytes, pos, b"vertex-ai"),
            ]),
            // openrouter: trailing \b
            9 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"OPENROUTER_API_KEY"),
                starts_ci(bytes, pos, b"openrouter.ai"),
                starts_ci(bytes, pos, b"openrouter/"),
                match_provider_ci(bytes, pos, b"openrouter"),
            ]),
            // litellm: case-sensitive, trailing \b
            10 => first_with_trailing_wb(bytes, &[
                starts_exact(bytes, pos, b"LITELLM"),
                starts_exact(bytes, pos, b"litellm"),
                starts_exact(bytes, pos, b"LiteLLM"),
                match_provider_exact(bytes, pos, b"litellm"),
            ]),
            // portkey: trailing \b
            11 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"PORTKEY_API_KEY"),
                starts_ci(bytes, pos, b"portkey"),
                match_provider_ci(bytes, pos, b"portkey"),
            ]),
            // ai-gateway: trailing \b
            12 => first_with_trailing_wb(bytes, &[
                starts_ci(bytes, pos, b"AI_GATEWAY"),
                starts_ci(bytes, pos, b"Vercel AI Gateway"),
                starts_ci(bytes, pos, b"ai-gateway"),
                match_provider_ci(bytes, pos, b"ai-gateway"),
            ]),
            _ => None,
        };
        if let Some(e) = end {
            return Some((pos, e));
        }
    }
    None
}

#[inline]
fn first_with_trailing_wb(bytes: &[u8], candidates: &[Option<usize>]) -> Option<usize> {
    for &cand in candidates {
        if let Some(end) = cand {
            if is_word_boundary(bytes, end) {
                return Some(end);
            }
        }
    }
    None
}
