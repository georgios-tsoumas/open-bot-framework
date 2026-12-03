import React, { useId } from 'react';

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  error?: string;
  helper?: string;
}

export const Input: React.FC<InputProps> = ({
  label,
  error,
  helper,
  className = '',
  ...props
}) => {
  const generatedId = useId();
  const id = props.id ?? generatedId;
  return (
    <div className="space-y-1.5">
      {label && (
        <label htmlFor={id} className="block text-sm font-medium text-content">{label}</label>
      )}
      <input
        className={`w-full px-3 py-2 text-sm bg-surface border rounded-lg text-content placeholder:text-content-subtle focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent transition-colors disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed dark:disabled:bg-gray-800 dark:disabled:text-gray-400 ${
          error ? 'border-red-500' : 'border-border'
        } ${className}`}
        {...props}
        id={id}
      />
      {error && <p className="text-xs text-red-500">{error}</p>}
      {helper && !error && <p className="text-xs text-content-subtle">{helper}</p>}
    </div>
  );
};
