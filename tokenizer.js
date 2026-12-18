/**
 * Zero-dependency BERT WordPiece tokenizer aligned 100% with HuggingFace `tokenizer.json`
 * (`BAAI/bge-small-zh-v1.5`: BertNormalizer + BertPreTokenizer + WordPiece).
 */

const RE_UNICODE_CONTROL = /^\p{C}$/u;
const RE_UNICODE_SPACE = /^\p{Zs}$/u;
const RE_UNICODE_MARK = /\p{Mn}/gu;
const RE_UNICODE_PUNC = /^\p{P}$/u;

function isWhitespace(ch, cp) {
  if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) {
    return true;
  }
  return RE_UNICODE_SPACE.test(ch);
}

function isControl(ch, cp) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
    return false;
  }
  return RE_UNICODE_CONTROL.test(ch);
}

function isChineseChar(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

function isBertPunctuation(ch, cp) {
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true;
  }
  return RE_UNICODE_PUNC.test(ch);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class BertWordPieceTokenizer {
  constructor(tokenizerJson) {
    if (!tokenizerJson || tokenizerJson.model?.type !== "WordPiece") {
      throw new Error("Unsupported tokenizer JSON: expected WordPiece model");
    }

    const norm = tokenizerJson.normalizer || {};
    this.cleanText = norm.clean_text !== false;
    this.handleChineseChars = norm.handle_chinese_chars !== false;
    this.lowercase = Boolean(norm.lowercase);
    this.stripAccents =
      norm.strip_accents === null || norm.strip_accents === undefined
        ? this.lowercase
        : Boolean(norm.strip_accents);

    const model = tokenizerJson.model;
    this.vocab = new Map(Object.entries(model.vocab || {}));
    this.unkToken = model.unk_token || "[UNK]";
    this.unkId = this.vocab.get(this.unkToken);
    if (this.unkId === undefined) {
      throw new Error(`Missing unk_token ${this.unkToken} in vocab`);
    }
    this.subwordPrefix = model.continuing_subword_prefix ?? "##";
    this.maxInputCharsPerWord = model.max_input_chars_per_word ?? 100;

    // Special / added tokens matched literally before normalization
    this.specialMap = new Map();
    const added = Array.isArray(tokenizerJson.added_tokens)
      ? tokenizerJson.added_tokens
      : [];
    for (const item of added) {
      if (item && typeof item.content === "string" && typeof item.id === "number") {
        this.specialMap.set(item.content, item.id);
      }
    }

    if (this.specialMap.size > 0) {
      const patterns = [...this.specialMap.keys()]
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp);
      this.specialRegex = new RegExp(`(${patterns.join("|")})`, "g");
    } else {
      this.specialRegex = null;
    }
  }

  normalize(text) {
    let out = "";
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (this.cleanText) {
        if (cp === 0 || cp === 0xfffd || isControl(ch, cp)) {
          continue;
        }
        if (isWhitespace(ch, cp)) {
          out += " ";
          continue;
        }
      }
      if (this.handleChineseChars && isChineseChar(cp)) {
        out += ` ${ch} `;
      } else {
        out += ch;
      }
    }

    if (this.stripAccents) {
      out = out.normalize("NFD").replace(RE_UNICODE_MARK, "");
    }
    if (this.lowercase) {
      out = out.toLowerCase();
    }
    return out;
  }

  preTokenize(normalizedText) {
    const tokens = [];
    let current = "";

    const flush = () => {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    };

    for (const ch of normalizedText) {
      const cp = ch.codePointAt(0);
      if (isWhitespace(ch, cp)) {
        flush();
      } else if (isBertPunctuation(ch, cp)) {
        flush();
        tokens.push(ch);
      } else {
        current += ch;
      }
    }
    flush();
    return tokens;
  }

  wordpiece(word) {
    const chars = Array.from(word);
    if (chars.length === 0) return [];
    if (chars.length > this.maxInputCharsPerWord) {
      return [this.unkId];
    }

    const subIds = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let matchedId = undefined;

      while (start < end) {
        let substr = chars.slice(start, end).join("");
        if (start > 0) {
          substr = this.subwordPrefix + substr;
        }
        const id = this.vocab.get(substr);
        if (id !== undefined) {
          matchedId = id;
          break;
        }
        end -= 1;
      }

      if (matchedId === undefined) {
        return [this.unkId];
      }
      subIds.push(matchedId);
      start = end;
    }

    return subIds;
  }

  encodeSegment(segment) {
    const normalized = this.normalize(segment);
    const words = this.preTokenize(normalized);
    const ids = [];
    for (const word of words) {
      const subIds = this.wordpiece(word);
      for (let i = 0; i < subIds.length; i++) {
        ids.push(subIds[i]);
      }
    }
    return ids;
  }

  /**
   * Encode text into token IDs (equivalent to `encode(text, add_special_tokens=False).ids`).
   */
  encodeIds(text) {
    if (!text) return [];
    const str = String(text);
    if (!this.specialRegex) {
      return this.encodeSegment(str);
    }

    const parts = str.split(this.specialRegex);
    const ids = [];
    for (const part of parts) {
      if (!part) continue;
      const specialId = this.specialMap.get(part);
      if (specialId !== undefined) {
        ids.push(specialId);
      } else {
        const segIds = this.encodeSegment(part);
        for (let i = 0; i < segIds.length; i++) {
          ids.push(segIds[i]);
        }
      }
    }
    return ids;
  }
}
