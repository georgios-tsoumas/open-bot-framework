import React from 'react';
import { Input } from './Input';

export interface BotFormValues {
  handle: string;
  endpoint: string;
  useDummyEndpoint: boolean;
  schemaVersion: string;
}

interface BotFormProps {
  value: BotFormValues;
  onChange: (next: BotFormValues) => void;
}

export const BotForm: React.FC<BotFormProps> = ({ value, onChange }) => {
  const set = <K extends keyof BotFormValues>(k: K, v: BotFormValues[K]) =>
    onChange({ ...value, [k]: v });

  return (
    <div className="space-y-4">
      <Input
        label="Bot handle"
        placeholder="my-bot"
        value={value.handle}
        onChange={(e) => set('handle', e.target.value)}
        helper="4–64 chars, alphanumeric and hyphens"
      />
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm font-medium text-content">
          <input
            type="checkbox"
            checked={value.useDummyEndpoint}
            onChange={(e) => {
              const enabled = e.target.checked;
              if (enabled && !window.confirm(
                'Enable the testing-only void endpoint?\n\nOBF will return dummy responses instead of calling your saved endpoint. This is only for testing, not real conversations. Your endpoint address will be kept.'
              )) return;
              set('useDummyEndpoint', enabled);
            }}
            className="h-4 w-4 accent-primary-500"
          />
          Void endpoint — testing only
        </label>
        <p className="text-xs text-content-muted">
          Use OBF's dummy response service to test message delivery.
        </p>
        {value.useDummyEndpoint && (
          <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
            Testing only: this bot returns dummy responses. The saved endpoint is inactive and will be used again when this option is turned off.
          </p>
        )}
      </div>
      <Input
        label="Endpoint"
        placeholder="https://api.example.com"
        value={value.endpoint}
        disabled={value.useDummyEndpoint}
        helper={value.useDummyEndpoint ? 'Saved endpoint retained while dummy responses are enabled.' : undefined}
        onChange={(e) => set('endpoint', e.target.value)}
      />
      <Input
        label="Schema version"
        value={value.schemaVersion}
        onChange={(e) => set('schemaVersion', e.target.value)}
      />
    </div>
  );
};

export const emptyBotForm: BotFormValues = { handle: '', endpoint: '', useDummyEndpoint: false, schemaVersion: 'v1.3' };
