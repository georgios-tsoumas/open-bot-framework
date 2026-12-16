import { useState } from 'react';
import { Plus, X } from 'lucide-react';

type RuleKey = 'requiredReplyTypes' | 'requiredReplyEvents';
type Props = {
    types: string[];
    events: string[];
    timeout: number;
    field: { min: number; max: number; default: number };
    onChange: (key: RuleKey | 'replyTimeoutMs', value: string[] | number) => void;
};

const examples = {
    requiredReplyTypes: ['message', 'event', 'invoke', 'conversationUpdate', 'messageReaction'],
    requiredReplyEvents: ['webchat/join', 'webchat/reaction']
};

export function ReplyExpectations({ types, events, timeout, field, onChange }: Props) {
    const [kind, setKind] = useState<RuleKey>('requiredReplyTypes');
    const [input, setInput] = useState('');
    const values = { requiredReplyTypes: types, requiredReplyEvents: events };
    const selected = values[kind];
    const isType = kind === 'requiredReplyTypes';
    const name = input.trim();
    const enabled = types.length + events.length > 0;
    const invalid = !Number.isSafeInteger(timeout) || timeout < field.min || timeout > field.max;
    const issue =
        selected.length >= 64
            ? 'Remove an entry before adding another.'
            : isType && name === 'typing'
              ? 'Typing indicators are never tracked.'
              : selected.includes(name)
                ? 'Already selected.'
                : '';
    function add() {
        if (!name || issue) return;
        onChange(kind, [...selected, name]);
        setInput('');
    }
    return (
        <section className="rounded-xl border border-border p-4 space-y-4" aria-labelledby="reply-heading">
            <div className="flex items-center justify-between gap-3 flex-wrap">
                <h3 id="reply-heading" className="text-sm font-semibold">
                    Reply expectations
                </h3>
                <span className="ops-pill">{enabled ? 'Reply tracking on' : 'POST acknowledgments only'}</span>
            </div>
            <p className="text-xs text-content-muted leading-relaxed">
                Only selected activities require a bot reply.{' '}
                {enabled
                    ? 'All others can complete silently.'
                    : 'With an empty list, recovery uses successful POSTs after the clean period. Reply delays have no effect on throughput.'}
            </p>
            {enabled && (
                <ul className="flex flex-wrap gap-2" aria-label="Required replies">
                    {(['requiredReplyTypes', 'requiredReplyEvents'] as const).map(key =>
                        values[key].map(value => (
                            <li
                                key={key + '-' + value}
                                className="inline-flex max-w-full items-center gap-2 rounded-lg bg-primary-500/10 pl-3 pr-1 py-1 text-xs"
                            >
                                <span className="text-content-muted">
                                    {key === 'requiredReplyTypes' ? 'Type' : 'Event'}
                                </span>
                                <code className="break-all">{value}</code>
                                <button
                                    type="button"
                                    className="p-1 rounded hover:bg-primary-500/15"
                                    aria-label={'Remove ' + (key === 'requiredReplyTypes' ? 'type ' : 'event ') + value}
                                    onClick={() =>
                                        onChange(
                                            key,
                                            values[key].filter(v => v !== value)
                                        )
                                    }
                                >
                                    <X size={14} />
                                </button>
                            </li>
                        ))
                    )}
                </ul>
            )}
            <div>
                <div className="flex flex-wrap items-center gap-2">
                    <select
                        className="ops-select w-full sm:w-auto"
                        aria-label="Match by"
                        value={kind}
                        onChange={e => {
                            setInput('');
                            setKind(e.target.value as RuleKey);
                        }}
                    >
                        <option value="requiredReplyTypes">Activity type</option>
                        <option value="requiredReplyEvents">Event name</option>
                    </select>
                    <input
                        className="ops-select min-w-0 flex-1"
                        aria-label="Reply rule"
                        maxLength={128}
                        list="reply-suggestions"
                        value={input}
                        placeholder={isType ? 'message' : 'webchat/join'}
                        onChange={e => setInput(e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                add();
                            }
                        }}
                    />
                    <datalist id="reply-suggestions">
                        {examples[kind]
                            .filter(v => !selected.includes(v))
                            .map(v => (
                                <option key={v} value={v} />
                            ))}
                    </datalist>
                    <button
                        type="button"
                        onClick={add}
                        disabled={!name || !!issue}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50 hover:bg-surface-muted"
                    >
                        <Plus size={15} />
                        Add
                    </button>
                </div>
                <p className="text-xs mt-2 text-content-muted" aria-live="polite">
                    {issue ||
                        (name
                            ? 'Choose Add to include this rule.'
                            : types.includes('event')
                              ? 'The event type covers all named events.'
                              : 'Matches are exact and case-sensitive. Choose Event name to require a specific event only.')}
                </p>
            </div>
            <div className="border-t border-border pt-4 flex flex-wrap items-center gap-3 justify-between">
                <label htmlFor="adaptive-replyTimeoutMs" className="text-sm font-medium">
                    Reply deadline (ms)
                    <span className="block text-xs text-content-muted font-normal mt-1">
                        {enabled ? 'Applies to new requests that match the list.' : 'Inactive until you add a rule.'}
                    </span>
                </label>
                <input
                    id="adaptive-replyTimeoutMs"
                    className="ops-select w-full sm:w-40"
                    type="number"
                    step={1}
                    min={field.min}
                    max={field.max}
                    disabled={!enabled && !invalid}
                    value={Number.isFinite(timeout) ? timeout : ''}
                    onChange={e => onChange('replyTimeoutMs', e.target.valueAsNumber)}
                />
            </div>
            {invalid && (
                <p role="alert" className="text-xs text-red-500">
                    Enter a whole number between {field.min} and {field.max} ms.
                </p>
            )}
        </section>
    );
}
