import { francAll } from 'franc-min';
import { extractBlocks, hasLegacyMarkers, parseMarkdown, sourceLanguageParagraphs, type ParsedMarkdown } from './markdown';

const TARGETS: Record<string, string> = {
  简体中文: 'cmn-Hans', 'zh-cn': 'cmn-Hans', 'zh-hans': 'cmn-Hans',
  繁體中文: 'cmn-Hant', 繁体中文: 'cmn-Hant', 'zh-tw': 'cmn-Hant', 'zh-hant': 'cmn-Hant',
  english: 'eng', en: 'eng', 日本語: 'jpn', ja: 'jpn', 한국어: 'kor', ko: 'kor',
  français: 'fra', fr: 'fra', deutsch: 'deu', de: 'deu', español: 'spa', es: 'spa',
  português: 'por', pt: 'por', italiano: 'ita', it: 'ita', русский: 'rus', ru: 'rus', العربية: 'arb', ar: 'arb',
};
// Positive orthographic evidence, not a converter. Shared or mixed characters
// cannot establish a Chinese variant, so the reader keeps its controls.
const HANS = /[这语书国学习们个对来时过说读写记体发译与为从经后边样现还进关开实点长间见问听让认应种动变线图页简万东车马门风云电]/g;
const HANT = /[這語書國學習們個對來時過說讀寫記體發譯與為從經後邊樣現還進關開實點長間見問聽讓認應種動變線圖頁簡萬東車馬門風雲電]/g;
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length || 0;

function foreignScript(text: string, code: string): boolean {
  const han = count(text, /\p{Script=Han}/gu);
  const kana = count(text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = count(text, /\p{Script=Hangul}/gu);
  const cyrillic = count(text, /\p{Script=Cyrillic}/gu);
  const arabic = count(text, /\p{Script=Arabic}/gu);
  if (code !== 'cmn' && code !== 'jpn' && han >= 8 || code !== 'jpn' && kana >= 4 || code !== 'kor' && hangul >= 4 || code !== 'rus' && cyrillic >= 8 || code !== 'arb' && arabic >= 8) return true;
  if (['cmn', 'jpn', 'kor', 'rus', 'arb'].includes(code)) {
    // A few product names or technical stack terms inside a predominantly
    // native-script paragraph should not look like a foreign-language passage.
    const nativeCount = code === 'cmn' ? han : code === 'jpn' ? han + kana : code === 'kor' ? hangul : code === 'rus' ? cyrillic : arabic;
    for (const run of text.match(/[\p{Script=Latin}\p{M}\s,'’";:!?().-]+/gu) || []) {
      const latin = count(run, /\p{Script=Latin}/gu);
      if (latin < 30) continue;
      const words = run.trim().split(/\s+/).filter(w => /[a-zA-Z]{2,}/.test(w));
      const looksLikeProse = words.length >= 6 && /\b(?:the|and|that|with|from|this|have|will|are|for|was|not|but|you|they|which|when|what|about|into|their|there|would|could|should)\b/i.test(run);
      if (looksLikeProse || nativeCount < 15 || latin >= nativeCount * 1.2) return true;
    }
  }
  return false;
}

export async function matchesTargetLanguage(paragraphs: string[], target: string, current = () => true): Promise<boolean> {
  const language = TARGETS[target.trim().toLowerCase()]; if (!language) return false;
  const [code, variant] = language.split('-');
  let letters = 0; let hans = 0; let hant = 0; let sample = ''; let samples = 0; let frame = performance.now();
  const identify = (text: string) => {
    const guesses = francAll(text, { minLength: 40 });
    // Scores are relative distances, not calibrated probabilities. Close
    // results are ambiguous and must never hide the only translation entry.
    return guesses[0] && (!guesses[1] || guesses[0][1] - guesses[1][1] >= 0.1) ? guesses[0][0] : undefined;
  };
  for (const paragraph of paragraphs) {
    if (!current() || foreignScript(paragraph, code)) return false;
    hans += count(paragraph, HANS); hant += count(paragraph, HANT);
    for (const part of paragraph.match(/[\s\S]{1,600}/gu) || []) {
      const size = count(part, /\p{L}/gu); letters += size;
      if (size >= 40) {
        if (identify(part) !== code) return false;
        for (const sentence of part.match(/[^.!?。！？]+[.!?。！？]?/gu) || []) {
          if (count(sentence, /\p{L}/gu) < 40) continue;
          const detected = identify(sentence); if (detected && detected !== code) return false;
        }
        samples++;
      }
      else sample += '\n' + part;
      if (count(sample, /\p{L}/gu) >= 80) { if (identify(sample) !== code) return false; samples++; sample = ''; }
      if (performance.now() - frame >= 8) { await new Promise(resolve => setTimeout(resolve, 0)); if (!current()) return false; frame = performance.now(); }
    }
  }
  if (letters < 60) return false;
  if (count(sample, /\p{L}/gu) >= 40) { if (identify(sample) !== code) return false; samples++; }
  if (!samples) return false;
  if (variant === 'Hans') return hans >= 2 && hant === 0;
  if (variant === 'Hant') return hant >= 2 && hans === 0;
  return true;
}

export interface NoteAnalysis { completed: number; damaged: boolean; legacy: boolean; matchesTarget: boolean; pending: boolean }
interface CachedAnalysis extends NoteAnalysis { text: string; target: string; storedCompleted: number; parsed?: ParsedMarkdown; timer?: ReturnType<typeof setTimeout> }

/** Runtime-only results, keyed by original Markdown and target. No note writes. */
export class NoteLanguageCache {
  private entries = new Map<string, CachedAnalysis>();
  constructor(private changed: () => void) {}
  get(path: string, text: string, target: string, storedCompleted = 0): NoteAnalysis {
    const previous = this.entries.get(path);
    if (previous?.text === text && previous.target === target && previous.storedCompleted === storedCompleted) return previous;
    if (previous?.timer) clearTimeout(previous.timer);
    const legacy = hasLegacyMarkers(text);
    const result: CachedAnalysis = { text, target, storedCompleted, completed: storedCompleted, damaged: false, legacy, matchesTarget: previous?.target === target && previous.matchesTarget || false, pending: false };
    this.entries.set(path, result);
    if (legacy) {
      try {
        result.parsed = previous?.text === text && previous.parsed ? previous.parsed : parseMarkdown(text);
        result.completed = Math.max(storedCompleted, result.parsed.groups.filter(group => group.entry).length);
        if (result.completed) { result.matchesTarget = false; return result; }
      } catch { result.damaged = true; result.matchesTarget = false; return result; }
    } else if (storedCompleted > 0) {
      result.matchesTarget = false;
      return result;
    } else {
      void extractBlocks;
    }
    result.pending = true;
    result.timer = setTimeout(() => {
      result.timer = undefined;
      const current = () => this.entries.get(path) === result;
      void Promise.resolve().then(() => matchesTargetLanguage(sourceLanguageParagraphs(text, result.parsed), target, current)).then(matches => {
        if (!current()) return;
        result.matchesTarget = matches; result.pending = false; this.changed();
      }).catch(() => {
        if (!current()) return;
        result.matchesTarget = false; result.pending = false; this.changed();
      });
    }, previous?.target === target ? 180 : 0);
    return result;
  }
  retain(paths: Set<string>) {
    for (const [path, entry] of this.entries) if (!paths.has(path)) { if (entry.timer) clearTimeout(entry.timer); this.entries.delete(path); }
  }
  clear() { this.retain(new Set()); }
}
