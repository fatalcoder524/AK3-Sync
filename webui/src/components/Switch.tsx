interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}

export function Switch({ checked, onChange, ariaLabel, disabled = false }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[26px] w-[44px] shrink-0 items-center rounded-full border transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-40 ${
        checked
          ? "bg-accent border-accent"
          : "bg-surface-active border-line-strong"
      }`}
    >
      <span
        className={`inline-block h-[20px] w-[20px] transform rounded-full transition-transform duration-200 shadow-sm ${
          checked
            ? "translate-x-[21px] bg-[#0B0D11]"
            : "translate-x-[2px] bg-ink-2"
        }`}
      />
    </button>
  );
}
