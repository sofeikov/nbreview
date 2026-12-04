//! Turns the TeX math of Markdown (`$…$` and `$$…$$`) into Unicode text, so a formula reads as
//! one: `\sigma(\beta_0 + \beta_1 d)` becomes `σ(β₀ + β₁d)`. It covers what notebooks usually
//! write: Greek letters, operators, sub- and superscripts, fractions, roots and accents.

fn symbol(name: &str) -> Option<&'static str> {
    Some(match name {
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "epsilon" | "varepsilon" => "ε",
        "zeta" => "ζ",
        "eta" => "η",
        "theta" | "vartheta" => "θ",
        "iota" => "ι",
        "kappa" => "κ",
        "lambda" => "λ",
        "mu" => "μ",
        "nu" => "ν",
        "xi" => "ξ",
        "pi" => "π",
        "rho" => "ρ",
        "sigma" => "σ",
        "tau" => "τ",
        "upsilon" => "υ",
        "phi" | "varphi" => "φ",
        "chi" => "χ",
        "psi" => "ψ",
        "omega" => "ω",
        "Gamma" => "Γ",
        "Delta" => "Δ",
        "Theta" => "Θ",
        "Lambda" => "Λ",
        "Xi" => "Ξ",
        "Pi" => "Π",
        "Sigma" => "Σ",
        "Phi" => "Φ",
        "Psi" => "Ψ",
        "Omega" => "Ω",
        "cdot" => "·",
        "times" => "×",
        "div" => "÷",
        "pm" => "±",
        "mp" => "∓",
        "le" | "leq" => "≤",
        "ge" | "geq" => "≥",
        "ne" | "neq" => "≠",
        "approx" => "≈",
        "sim" => "∼",
        "equiv" => "≡",
        "propto" => "∝",
        "infty" => "∞",
        "sum" => "∑",
        "prod" => "∏",
        "int" => "∫",
        "partial" => "∂",
        "nabla" => "∇",
        "in" => "∈",
        "notin" => "∉",
        "subset" => "⊂",
        "subseteq" => "⊆",
        "cup" => "∪",
        "cap" => "∩",
        "forall" => "∀",
        "exists" => "∃",
        "to" | "rightarrow" => "→",
        "leftarrow" | "gets" => "←",
        "Rightarrow" | "implies" => "⇒",
        "Leftrightarrow" | "iff" => "⇔",
        "mapsto" => "↦",
        "mid" => "|",
        "ldots" | "dots" => "…",
        "cdots" => "⋯",
        "top" => "⊤",
        "circ" => "∘",
        "star" => "⋆",
        "langle" => "⟨",
        "rangle" => "⟩",
        "lfloor" => "⌊",
        "rfloor" => "⌋",
        "lceil" => "⌈",
        "rceil" => "⌉",
        "{" => "{",
        "}" => "}",
        "%" => "%",
        "$" => "$",
        "&" => "&",
        "#" => "#",
        "_" => "_",
        "|" => "‖",
        "," | ";" | ":" | " " | "quad" => " ",
        "qquad" => "  ",
        "!" | "left" | "right" | "big" | "Big" | "bigg" | "Bigg" | "displaystyle" | "limits" | "nolimits" => "",
        "log" | "ln" | "exp" | "sin" | "cos" | "tan" | "max" | "min" | "arg" | "lim" | "det" | "sup" | "inf" => return None,
        _ => return None,
    })
}

fn blackboard(c: char) -> Option<char> {
    Some(match c {
        'R' => 'ℝ',
        'N' => 'ℕ',
        'Z' => 'ℤ',
        'Q' => 'ℚ',
        'C' => 'ℂ',
        'P' => 'ℙ',
        'E' => '𝔼',
        _ => return None,
    })
}

fn subscript(c: char) -> Option<char> {
    let i = "0123456789+-=()aehijklmnoprstuvxβγρφχ".find(c)?;
    "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓᵦᵧᵨᵩᵪ".chars().nth("0123456789+-=()aehijklmnoprstuvxβγρφχ"[..i].chars().count())
}

fn superscript(c: char) -> Option<char> {
    const FROM: &str = "0123456789+-=()abcdefghijklmnoprstuvwxyzTβγθφχ";
    const TO: &str = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵀᵝᵞᶿᵠᵡ";
    let i = FROM.find(c)?;
    TO.chars().nth(FROM[..i].chars().count())
}

struct Parser {
    chars: Vec<char>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    /// A `{…}` group, or the next single token.
    fn argument(&mut self) -> String {
        while self.peek() == Some(' ') {
            self.pos += 1;
        }
        match self.peek() {
            Some('{') => {
                self.pos += 1;
                let inner = self.sequence(Some('}'));
                self.pos += 1;
                inner
            }
            Some('\\') => self.command(),
            Some(c) => {
                self.pos += 1;
                c.to_string()
            }
            None => String::new(),
        }
    }

    /// The raw text of a `{…}` group, for `\text`.
    fn raw_group(&mut self) -> String {
        if self.peek() != Some('{') {
            return self.argument();
        }
        self.pos += 1;
        let mut depth = 1;
        let mut out = String::new();
        while let Some(c) = self.peek() {
            self.pos += 1;
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            out.push(c);
        }
        out
    }

    fn command(&mut self) -> String {
        self.pos += 1;
        let start = self.pos;
        while self.peek().is_some_and(|c| c.is_ascii_alphabetic()) {
            self.pos += 1;
        }
        if self.pos == start && self.peek().is_some() {
            self.pos += 1;
        }
        let name: String = self.chars[start..self.pos].iter().collect();
        match name.as_str() {
            "text" | "textrm" | "textit" | "mathrm" | "mathit" | "operatorname" | "textbf" | "mathbf" | "mathsf" | "mathcal" | "boldsymbol" | "bm" => {
                if matches!(name.as_str(), "text" | "textrm" | "textit" | "textbf") {
                    self.raw_group()
                } else {
                    self.argument()
                }
            }
            "mathbb" => self.argument().chars().map(|c| blackboard(c).unwrap_or(c)).collect(),
            "frac" | "dfrac" | "tfrac" => {
                let (a, b) = (self.argument(), self.argument());
                format!("{}/{}", wrap(&a), wrap(&b))
            }
            "sqrt" => format!("√{}", wrap(&self.argument())),
            "hat" | "widehat" => accent(&self.argument(), '\u{302}'),
            "bar" | "overline" => accent(&self.argument(), '\u{304}'),
            "tilde" | "widetilde" => accent(&self.argument(), '\u{303}'),
            "vec" => accent(&self.argument(), '\u{20d7}'),
            "dot" => accent(&self.argument(), '\u{307}'),
            other => match symbol(other) {
                Some(s) => s.to_string(),
                None => other.to_string(),
            },
        }
    }

    fn script(&mut self, sup: bool) -> String {
        let arg = self.argument();
        let map = if sup { superscript } else { subscript };
        match arg.chars().map(map).collect::<Option<String>>() {
            Some(s) if !arg.is_empty() => s,
            _ if sup => format!("^{}", wrap(&arg)),
            _ => format!("_{}", wrap(&arg)),
        }
    }

    fn sequence(&mut self, end: Option<char>) -> String {
        let mut out = String::new();
        while let Some(c) = self.peek() {
            if Some(c) == end {
                break;
            }
            match c {
                '\\' => out.push_str(&self.command()),
                '_' => {
                    self.pos += 1;
                    out.push_str(&self.script(false));
                }
                '^' => {
                    self.pos += 1;
                    out.push_str(&self.script(true));
                }
                '{' => {
                    self.pos += 1;
                    out.push_str(&self.sequence(Some('}')));
                    self.pos += 1;
                }
                '}' => self.pos += 1,
                '&' => self.pos += 1,
                '\n' => {
                    self.pos += 1;
                    out.push(' ');
                }
                c => {
                    self.pos += 1;
                    out.push(c);
                }
            }
        }
        out
    }
}

fn wrap(s: &str) -> String {
    if s.chars().count() <= 1 || s.chars().all(|c| c.is_alphanumeric()) { s.to_string() } else { format!("({s})") }
}

fn accent(s: &str, mark: char) -> String {
    let mut out = s.to_string();
    out.push(mark);
    out
}

/// One TeX formula as Unicode text.
pub fn to_unicode(tex: &str) -> String {
    let mut p = Parser { chars: tex.chars().collect(), pos: 0 };
    let out = p.sequence(None);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Escapes what Markdown would read as emphasis or code inside a converted formula.
fn escape(s: &str) -> String {
    s.chars().fold(String::new(), |mut out, c| {
        if "*_`[]<>\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
        out
    })
}

/// Markdown with each `$…$` and `$$…$$` formula outside code replaced by its Unicode text.
/// A display formula becomes a paragraph of its own.
pub fn markdown_math(md: &str) -> String {
    let mut out = String::new();
    let mut in_fence = false;
    // Code fences pass through untouched; everything else goes through the formula scanner.
    let mut chunk = String::new();
    for line in md.split_inclusive('\n') {
        let t = line.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            if !in_fence {
                out.push_str(&scan(&chunk));
                chunk.clear();
            }
            in_fence = !in_fence;
            out.push_str(line);
            continue;
        }
        if in_fence {
            out.push_str(line);
        } else {
            chunk.push_str(line);
        }
    }
    out.push_str(&scan(&chunk));
    out
}

#[derive(Debug, PartialEq)]
pub enum Span {
    Code,
    /// A formula; the range covers its dollar signs, `tex` its body.
    Math { tex: std::ops::Range<usize> },
}

/// The inline code spans and formulas of Markdown text (without fenced code blocks).
pub fn spans(text: &str) -> Vec<(std::ops::Range<usize>, Span)> {
    let mut out = Vec::new();
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'`' => {
                // Inline code: up to the closing run of backticks.
                let run = b[i..].iter().take_while(|&&c| c == b'`').count();
                let fence = &text[i..i + run];
                let end = text[i + run..].find(fence).map(|p| i + run + p + run).unwrap_or(b.len());
                out.push((i..end, Span::Code));
                i = end;
            }
            b'\\' => i += 2,
            b'$' => {
                let display = b.get(i + 1) == Some(&b'$');
                let open = if display { 2 } else { 1 };
                let close = if display { "$$" } else { "$" };
                let body_start = i + open;
                match text[body_start..].find(close) {
                    Some(p) if p > 0 && (display || !text[body_start..body_start + p].contains('\n')) => {
                        let end = body_start + p + close.len();
                        out.push((i..end, Span::Math { tex: body_start..body_start + p }));
                        i = end;
                    }
                    _ => i += open,
                }
            }
            _ => i += 1,
        }
    }
    out
}

fn scan(text: &str) -> String {
    let mut out = String::new();
    let mut last = 0;
    for (range, span) in spans(text) {
        if let Span::Math { tex } = span {
            out.push_str(&text[last..range.start]);
            out.push_str(&escape(&to_unicode(&text[tex])));
            last = range.end;
        }
    }
    out.push_str(&text[last..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_common_math() {
        assert_eq!(to_unicode(r"p(\text{goal}) = \sigma(\beta_0 + \beta_1 d + \beta_2 \theta)"), "p(goal) = σ(β₀ + β₁ d + β₂ θ)");
        assert_eq!(to_unicode(r"\frac{1}{1 + e^{-z}}"), "1/(1 + e⁻ᶻ)");
        assert_eq!(to_unicode(r"x_{ij}^2 \le \sqrt{n}"), "xᵢⱼ² ≤ √n");
        assert_eq!(to_unicode(r"\hat{y}"), "y\u{302}");
    }

    #[test]
    fn replaces_formulas_outside_code() {
        let md = "where $d$ is the distance and `$x$` stays\n\n$$\na_1\n$$";
        assert_eq!(markdown_math(md), "where d is the distance and `$x$` stays\n\na₁");
    }
}
