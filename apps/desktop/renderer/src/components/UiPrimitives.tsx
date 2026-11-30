import React, { type ButtonHTMLAttributes, type ReactNode } from 'react';

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  type = 'button',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  children: ReactNode;
}) {
  const classes = [
    'cd-btn',
    variant === 'primary' ? 'cd-btn--primary' : variant === 'danger' ? 'cd-btn--danger' : '',
    size === 'sm' ? 'cd-btn--sm' : size === 'lg' ? 'cd-btn--lg' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button type={type} className={classes} {...rest}>
      {children}
    </button>
  );
}

export function Badge({
  tone = 'neutral',
  children
}: {
  tone?: 'neutral' | 'info' | 'warn' | 'danger';
  children: ReactNode;
}) {
  const cls =
    tone === 'info'
      ? 'cd-badge cd-badge--info'
      : tone === 'warn'
        ? 'cd-badge cd-badge--warn'
        : tone === 'danger'
          ? 'cd-badge cd-badge--danger'
          : 'cd-badge';
  return <span className={cls}>{children}</span>;
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled,
  label
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`cd-switch ${checked ? 'is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="cd-switch-knob" />
    </button>
  );
}

export function EmptyState({
  title,
  description,
  action
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="cd-card" style={{ textAlign: 'center', padding: '40px 24px' }}>
      <h3 style={{ margin: '0 0 6px', fontSize: 15 }}>{title}</h3>
      <p style={{ margin: '0 0 16px', color: 'var(--ink-muted)', fontSize: 13 }}>{description}</p>
      {action}
    </div>
  );
}
