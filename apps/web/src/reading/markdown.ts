import { compareRecords } from './policy';
import { locationLabel } from './types';
import type { TranslationRecord } from './types';

const inline = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/([\\`*_{}[\]<>|])/g, '\\$1');
const stripSliceSuffix = (label: string) => label.replace(/\s*\(\d+\/\d+\)$/, '').trim();
const configurationKey = ({ settings }: TranslationRecord) => JSON.stringify([
    settings.provider, settings.model, settings.targetLanguage, settings.promptStyle,
    settings.temperature, settings.systemPrompt, settings.endpointHash,
]);

function sectionTitle(record: TranslationRecord, index: number) {
    if (record.scope === 'chapter') {
        const cleaned = record.label ? stripSliceSuffix(record.label) : '';
        if (cleaned) return cleaned;
        return locationLabel(record.locator) || `Chapter ${index + 1}`;
    }
    if (record.label?.trim()) return stripSliceSuffix(record.label.trim());
    const location = locationLabel(record.locator) || `Part ${index + 1}`;
    if (record.scope === 'selection') return [location, 'Selection'].filter(Boolean).join(' · ');
    if (record.locator?.type === 'epub') return [location, 'Current view'].filter(Boolean).join(' · ');
    return location;
}

interface ExportGroup {
    key: string;
    title: string;
    records: TranslationRecord[];
}

function groupRecordsForExport(records: TranslationRecord[]): ExportGroup[] {
    const groups: ExportGroup[] = [];
    for (let i = 0; i < records.length; i++) {
        const record = records[i];
        const title = sectionTitle(record, i);
        const key = record.scope === 'chapter'
            ? `chapter:${record.locator?.type === 'epub' ? (record.locator.section ?? '') : ''}:${title}`
            : record.scope === 'page' && record.locator?.type === 'pdf'
                ? `pdf-page:${record.locator.page}`
                : `single:${record.id}`;
        const previous = groups.at(-1);
        if (previous && previous.key === key) {
            previous.records.push(record);
        } else {
            groups.push({ key, title, records: [record] });
        }
    }
    return groups;
}

export function buildReadingMarkdown(title: string, sourceLabel: string, entries: TranslationRecord[], documentId?: string) {
    const records = entries.filter(record => record.translation.trim()
        && (!documentId || !record.documentId || record.documentId === documentId)).sort(compareRecords);
    if (!records.length) throw new Error('No completed translations to export.');
    const source = title.replace(/[\r\n]+/g, ' ').trim() || 'ReadAcross Translation';
    const name = source.replace(/\.(pdf|epub)$/i, '').trim() || 'ReadAcross Translation';
    const fileName = `${name.replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/\.+$/g, '').slice(0, 120).trim() || 'ReadAcross'}.translated.md`;
    const configurations = [...new Set(records.map(configurationKey))];
    const groups = groupRecordsForExport(records);
    const body = groups.map(group => [
        `## ${inline(group.title)}`,
        // Preserve Markdown indentation, hard line breaks, lists, tables and code; export translations only.
        group.records
            .map(record => record.translation.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, ''))
            .join('\n\n'),
    ].join('\n\n')).join('\n\n');
    const details = groups.map((group, index) => {
        const first = group.records[0];
        const last = group.records[group.records.length - 1];
        const uniqueConfigs: TranslationRecord[] = [];
        const seenConfigKeys = new Set<string>();
        for (const rec of group.records) {
            const cfgKey = configurationKey(rec);
            if (!seenConfigKeys.has(cfgKey)) {
                seenConfigKeys.add(cfgKey);
                uniqueConfigs.push(rec);
            }
        }
        const configSummary = uniqueConfigs.map(rec => {
            const { settings } = rec;
            return [
                inline(settings.targetLanguage),
                inline(settings.promptStyle),
                `${inline(settings.provider)} / ${inline(settings.model)}`,
                `Temperature ${settings.temperature}`,
                configurations.length > 1 ? `Configuration ${configurations.indexOf(configurationKey(rec)) + 1}` : '',
            ].filter(Boolean).join(' · ');
        }).join('; ');
        const values = [inline(last.createdAt), configSummary];
        let range = '';
        if (first.locator?.type === 'epub') {
            const startCfi = first.locator.cfi;
            const endCfi = last.locator?.type === 'epub' ? (last.locator.endCfi || (last !== first ? last.locator.cfi : undefined)) : undefined;
            range = `\n   CFI: ${inline(startCfi)}${endCfi && endCfi !== startCfi ? ` → ${inline(endCfi)}` : ''}`;
        }
        return `${index + 1}. **${inline(group.title)}** — ${values.filter(Boolean).join(' · ')}${range}`;
    }).join('\n');
    const markdown = [
        `# ${inline(name)}`,
        `> Source: ${inline(source)} · ${inline(sourceLabel)}\n> ${groups.length} completed translation${groups.length === 1 ? '' : 's'}. Untranslated content is not included.`,
        body,
        '---',
        '## Translation details',
        configurations.length > 1 ? 'Multiple generation configurations were used, including any prompt variants.' : '',
        details,
    ].filter(Boolean).join('\n\n');
    return { markdown: `${markdown}\n`, fileName };
}
