import { useEffect, useState } from 'react';
import { apiClient } from '@/services/api';

import { ReplyExpectations } from './ReplyExpectations';

export type SettingsValues = Record<string, number | boolean | string | string[]>;
const same = (a: SettingsValues[string], b: SettingsValues[string]) =>
    Array.isArray(a) ? JSON.stringify(a) === JSON.stringify(b) : a === b;
const settingLabel: Record<string, string> = {
    enabled: 'Adaptive mode',
    controller: 'Controller',
    requiredReplyTypes: 'Activity types',
    requiredReplyEvents: 'Event names'
};
const describe = (value: SettingsValues[string]) =>
    Array.isArray(value) ? value.join(', ') || 'None' : value === 'operator' ? 'Empirical' : String(value);

export interface AdaptiveSettingsView {
    botId: string;
    revision: number;
    runtimeRevision: number | null;
    defaults: SettingsValues;
    overrides: SettingsValues;
    effective: SettingsValues;
    fields: Record<
        string,
        { label: string; default: number; min: number; max: number; unit: string; group: string; help: string }
    >;
    editable: boolean;
    warning: string;
    history: Array<{
        revision: number;
        at: string;
        actor: string;
        overrides: SettingsValues;
        effective?: SettingsValues;
    }>;
    restartOnly: Record<string, string | number>;
}

export function AdvancedAdaptiveSettings({ botId }: { botId: string }) {
    const [open, setOpen] = useState(true);
    const [data, setData] = useState<AdaptiveSettingsView | null>(null);
    const [draft, setDraft] = useState<SettingsValues>({});
    const [acknowledged, setAcknowledged] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [reload, setReload] = useState(0);
    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setBusy(true);
        setError('');
        setData(null);
        setAcknowledged(false);
        apiClient
            .getAdaptiveSettings(botId)
            .then(value => {
                if (!cancelled) {
                    setData(value);
                    setDraft(value.effective);
                }
            })
            .catch(() => {
                if (!cancelled) setError('Could not load advanced settings. Reload to try again.');
            })
            .finally(() => {
                if (!cancelled) setBusy(false);
            });
        return () => {
            cancelled = true;
        };
    }, [botId, open, reload]);
    const changes = data ? Object.keys(draft).filter(key => !same(draft[key], data.effective[key])) : [];
    const selectable = data?.restartOnly.strategy === 'operator' || data?.restartOnly.strategy === 'capacitor';
    const mode = !draft.enabled ? 'fixed' : selectable ? String(draft.controller ?? 'operator') : 'equilibrium';
    const types = Array.isArray(draft.requiredReplyTypes) ? draft.requiredReplyTypes : [];
    const events = Array.isArray(draft.requiredReplyEvents) ? draft.requiredReplyEvents : [];
    const replySettings = Array.isArray(data?.defaults.requiredReplyTypes);
    const visible = (key: string) =>
        mode === 'fixed'
            ? key === 'fixedRate'
            : (!replySettings || key !== 'replyTimeoutMs') &&
              key !== 'fixedRate' &&
              (!key.startsWith('capacitor') || mode === 'capacitor');
    const fuseThreshold = Number(draft.capacitorFuseThreshold);
    const fuseWindow = Number(draft.capacitorFuseWindowSeconds);
    const validFuse = (key: string, value: number) => {
        const field = data?.fields[key];
        return field && Number.isSafeInteger(value) && value >= field.min && value <= field.max;
    };
    const fuseValid =
        validFuse('capacitorFuseThreshold', fuseThreshold) && validFuse('capacitorFuseWindowSeconds', fuseWindow);
    async function save() {
        if (!data) return;
        setBusy(true);
        setError('');
        setNotice('');
        const overrides = Object.fromEntries(
            Object.entries(draft).filter(([key, value]) => !same(value, data.defaults[key]))
        );
        try {
            const next = await apiClient.saveAdaptiveSettings(botId, data.revision, overrides, acknowledged);
            setData(next);
            setDraft(next.effective);
            setAcknowledged(false);
            setNotice(
                next.runtimeRevision === next.revision
                    ? 'Saved. Workers pick up this configuration within 6 seconds. Existing request deadlines stay unchanged.'
                    : 'Saved in the database. Runtime propagation is pending; reload to check its status.'
            );
        } catch (e: unknown) {
            const response = (e as { response?: { status?: number; data?: { message?: string | string[] } } }).response;
            setError(
                response?.status === 409
                    ? 'Another session changed these settings. Reload and review before saving again.'
                    : String(response?.data?.message || 'Save failed. Your edits are still here.')
            );
        } finally {
            setBusy(false);
        }
    }
    return (
        <section className="ops-panel">
            <button
                type="button"
                className="text-sm font-semibold flex w-full items-center justify-between"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
            >
                <span>Advanced throughput settings</span>
                <span aria-hidden="true">{open ? '−' : '+'}</span>
            </button>
            {open && (
                <div className="mt-5 space-y-5">
                    <div className="ops-notice text-amber-700 dark:text-amber-300" role="note">
                        <strong>Do NOT change these settings unless you know what you are doing.</strong>
                        <p className="mt-1 text-xs">
                            Changes affect live traffic for this bot connection across every worker. Higher rates can
                            overload the bot; shorter deadlines can classify legitimate slow work as failures.
                        </p>
                    </div>
                    {error && (
                        <p role="alert" className="text-sm text-red-500">
                            {error}
                        </p>
                    )}
                    {notice && (
                        <p role="status" className="text-sm text-teal-600 dark:text-teal-400">
                            {notice}
                        </p>
                    )}
                    <button
                        type="button"
                        className="text-xs underline"
                        onClick={() => {
                            setNotice('');
                            setReload(v => v + 1);
                        }}
                        disabled={busy}
                    >
                        Reload saved settings
                    </button>
                    {!data && busy && <p>Loading settings…</p>}
                    {data && (
                        <>
                            <p className="text-xs text-content-muted">
                                Saved revision {data.revision} ·{' '}
                                {data.runtimeRevision === data.revision
                                    ? 'Published to workers'
                                    : 'Propagation pending'}{' '}
                                · Overrides are stored in the database.
                            </p>
                            {!data.editable && (
                                <p className="ops-notice">
                                    Live tuning requires a regular HTTP bot connection and a supported deployment
                                    strategy.
                                </p>
                            )}
                            <fieldset disabled={busy || !data.editable} className="space-y-5 disabled:opacity-60">
                                <label className="block text-sm font-medium" htmlFor="delivery-mode">
                                    Delivery mode
                                </label>
                                <select
                                    id="delivery-mode"
                                    className="ops-select"
                                    value={mode}
                                    onChange={e => {
                                        const choice = e.target.value;
                                        setAcknowledged(false);
                                        setNotice('');
                                        setDraft({
                                            ...draft,
                                            enabled: choice !== 'fixed',
                                            ...(selectable && choice !== 'fixed' ? { controller: choice } : {})
                                        });
                                    }}
                                >
                                    <option value="fixed">Fixed</option>
                                    {selectable ? (
                                        <>
                                            <option value="operator">Adaptive – Empirical</option>
                                            <option value="capacitor">Adaptive – Capacitor</option>
                                        </>
                                    ) : (
                                        <option value="equilibrium">Adaptive – Equilibrium</option>
                                    )}
                                </select>
                                <p className="text-xs text-content-muted">
                                    {mode === 'fixed'
                                        ? 'All workers share this rate. Endpoint caps, retry cooldowns and conversation ordering still apply.'
                                        : mode === 'capacitor'
                                          ? 'Smooths demand with an RC filter. The slow-blow fuse cuts admission to the minimum when failures exceed the threshold within the rolling window. The limiter can reduce throughput sooner.'
                                          : mode === 'operator'
                                            ? 'The 2.2.1 controller raises throughput in small steps and backs off on transport failures and missing replies.'
                                            : 'Adjusts throughput from completed work and failures.'}
                                </p>
                                {mode === 'capacitor' && fuseValid && (
                                    <p className="text-xs font-medium">
                                        Fuse trips on failure #{fuseThreshold + 1} within {fuseWindow} s across all
                                        workers for this bot.
                                    </p>
                                )}
                                {mode !== 'fixed' && replySettings && (
                                    <ReplyExpectations
                                        types={types}
                                        events={events}
                                        timeout={Number(draft.replyTimeoutMs)}
                                        field={data.fields.replyTimeoutMs}
                                        onChange={(key, value) => {
                                            setDraft({ ...draft, [key]: value });
                                            setAcknowledged(false);
                                            setNotice('');
                                        }}
                                    />
                                )}
                                {[
                                    ...new Set(
                                        Object.entries(data.fields)
                                            .filter(([key]) => visible(key))
                                            .map(([, f]) => f.group)
                                    )
                                ].map(group => (
                                    <details key={group} className="rounded-lg border border-current/10 p-4" open>
                                        <summary className="cursor-pointer text-sm font-semibold">{group}</summary>
                                        <div className="grid md:grid-cols-2 gap-5 mt-5">
                                            {Object.entries(data.fields)
                                                .filter(([key, f]) => f.group === group && visible(key))
                                                .map(([key, f]) => (
                                                    <div key={key}>
                                                        <label
                                                            htmlFor={`adaptive-${key}`}
                                                            className="block text-xs font-medium mb-2"
                                                        >
                                                            {f.label}{' '}
                                                            <span className="text-content-muted">({f.unit})</span>
                                                        </label>
                                                        <input
                                                            id={`adaptive-${key}`}
                                                            className="ops-select w-full"
                                                            type="number"
                                                            min={f.min}
                                                            max={f.max}
                                                            step={key.startsWith('capacitorFuse') ? 1 : 'any'}
                                                            value={
                                                                Number.isFinite(draft[key]) ? Number(draft[key]) : ''
                                                            }
                                                            onChange={e =>
                                                                setDraft({
                                                                    ...draft,
                                                                    [key]:
                                                                        e.target.value === ''
                                                                            ? NaN
                                                                            : Number(e.target.value)
                                                                })
                                                            }
                                                        />
                                                        <p className="text-[11px] text-content-muted mt-2">
                                                            {f.help} Default: {String(data.defaults[key])}. Range:{' '}
                                                            {f.min}–{f.max}.
                                                        </p>
                                                    </div>
                                                ))}
                                        </div>
                                    </details>
                                ))}
                                {changes.length > 0 && (
                                    <div className="text-xs rounded-lg border border-current/10 p-4">
                                        <strong>Changes to apply</strong>
                                        <ul className="mt-2 space-y-1">
                                            {changes.map(key => (
                                                <li key={key}>
                                                    {data.fields[key]?.label || settingLabel[key] || key}{' '}
                                                    {describe(data.effective[key])} → {describe(draft[key])}
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                )}
                                <label className="flex gap-3 items-start text-xs">
                                    <input
                                        type="checkbox"
                                        checked={acknowledged}
                                        onChange={e => setAcknowledged(e.target.checked)}
                                    />
                                    I understand these changes affect live traffic and have reviewed the values.
                                </label>
                                <div className="flex gap-4 items-center">
                                    <button
                                        type="button"
                                        className="px-4 py-2 rounded-lg bg-primary-600 text-white text-sm disabled:opacity-50"
                                        disabled={
                                            !acknowledged ||
                                            (!!data.fields.capacitorFuseThreshold && !fuseValid) ||
                                            !changes.length ||
                                            (replySettings &&
                                                (!Number.isSafeInteger(draft.replyTimeoutMs) ||
                                                    Number(draft.replyTimeoutMs) < data.fields.replyTimeoutMs.min ||
                                                    Number(draft.replyTimeoutMs) > data.fields.replyTimeoutMs.max)) ||
                                            Object.values(draft).some(v => typeof v === 'number' && !Number.isFinite(v))
                                        }
                                        onClick={() => void save()}
                                    >
                                        {busy ? 'Saving…' : 'Save and apply'}
                                    </button>
                                    <button
                                        type="button"
                                        className="text-xs underline"
                                        onClick={() => {
                                            setDraft(data.defaults);
                                            setAcknowledged(false);
                                            setNotice('Defaults loaded into the form. Review and save to apply.');
                                        }}
                                    >
                                        Restore defaults in form
                                    </button>
                                </div>
                            </fieldset>
                            <details open className="text-xs text-content-muted">
                                <summary className="cursor-pointer">Deployment settings · read only</summary>
                                <p className="mt-2">
                                    These define observation history or process structure and require a coordinated
                                    restart.
                                </p>
                                <ul className="mt-2">
                                    {Object.entries(data.restartOnly).map(([key, value]) => (
                                        <li key={key}>
                                            {key}: {value}
                                        </li>
                                    ))}
                                </ul>
                            </details>
                            <details open className="text-xs text-content-muted">
                                <summary className="cursor-pointer">Recent changes ({data.history.length})</summary>
                                <ul className="space-y-2 mt-3">
                                    {[...data.history].reverse().map(h => (
                                        <li key={h.revision}>
                                            Revision {h.revision} · {new Date(h.at).toLocaleString()} · {h.actor}
                                            <button
                                                type="button"
                                                className="ml-3 underline"
                                                disabled={busy || !data.editable}
                                                onClick={() => {
                                                    setDraft({ ...data.defaults, ...(h.effective ?? h.overrides) });
                                                    setAcknowledged(false);
                                                    setNotice(
                                                        `Revision ${h.revision} loaded into the form. Review and save to apply.`
                                                    );
                                                }}
                                            >
                                                Load into form
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            </details>
                        </>
                    )}
                </div>
            )}
        </section>
    );
}
