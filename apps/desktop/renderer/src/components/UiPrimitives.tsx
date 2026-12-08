import React, { useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { useSlidingIndicator } from './MotionPrimitives.js';

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  type = 'button',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'accent' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  children: ReactNode;
}) {
  const classes = [
    'cd-btn',
    variant === 'primary' && 'cd-btn--primary',
    variant === 'accent' && 'cd-btn--accent',
    variant === 'ghost' && 'cd-btn--ghost',
    variant === 'danger' && 'cd-btn--danger',
    size === 'sm' && 'cd-btn--sm',
    size === 'lg' && 'cd-btn--lg',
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

export type Tone = 'neutral' | 'accent' | 'warning' | 'negative';

export function Badge({ tone = 'neutral', children }: { tone?: Tone | 'info' | 'warn' | 'danger'; children: ReactNode }) {
  const resolved: Tone =
    tone === 'info' ? 'accent' : tone === 'warn' ? 'warning' : tone === 'danger' ? 'negative' : tone;
  const cls = resolved === 'neutral' ? 'cd-pill' : `cd-pill cd-pill--${resolved}`;
  return <span className={cls}>{children}</span>;
}

export function Dot({ tone = 'neutral', pulse = false }: { tone?: Tone; pulse?: boolean }) {
  return (
    <span
      className={[
        'cd-dot',
        tone !== 'neutral' && `cd-dot--${tone}`,
        pulse && 'cd-dot--pulse'
      ].filter(Boolean).join(' ')}
      aria-hidden="true"
    />
  );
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

export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label
}: {
  value: T;
  onChange: (next: T) => void;
  items: Array<{ id: T; label: string; count?: number }>;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const indicator = useSlidingIndicator(ref, '.cd-tab.is-active', `${value}:${items.length}`);

  return (
    <div ref={ref} className="cd-tabs" role="tablist" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          className={`cd-tab ${value === item.id ? 'is-active' : ''}`}
          onClick={() => onChange(item.id)}
        >
          {item.label}
          {item.count !== undefined && <span className="cd-tab-count">{item.count}</span>}
        </button>
      ))}
      {indicator.visible && (
        <span
          aria-hidden="true"
          className={`cd-tabs-indicator ${indicator.animated ? 'is-animated' : ''}`}
          style={{
            width: `${indicator.width}px`,
            transform: `translate3d(${indicator.x}px, 0, 0)`
          }}
        />
      )}
    </div>
  );
}

export function Segment<T extends string>({
  value,
  onChange,
  items,
  label
}: {
  value: T;
  onChange: (next: T) => void;
  items: Array<{ id: T; label: string }>;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const thumb = useSlidingIndicator(ref, 'button.is-active', `${value}:${items.map((i) => i.label).join('|')}`);

  return (
    <div ref={ref} className="cd-segment" role="radiogroup" aria-label={label}>
      {thumb.visible && (
        <span
          aria-hidden="true"
          className={`cd-segment-thumb ${thumb.animated ? 'is-animated' : ''}`}
          style={{
            width: `${thumb.width}px`,
            height: `${thumb.height}px`,
            transform: `translate3d(${thumb.x}px, ${thumb.y}px, 0)`
          }}
        />
      )}
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="radio"
          aria-checked={value === item.id}
          className={value === item.id ? 'is-active' : ''}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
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
    <div className="cd-panel cd-panel--well" style={{ padding: '32px 26px' }}>
      <h2 className="cd-section-title">{title}</h2>
      <p className="cd-subline" style={{ marginBottom: action ? 18 : 0 }}>{description}</p>
      {action}
    </div>
  );
}
