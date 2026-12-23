import { SNXWBOX_BANNER_TEXT } from '../lib/snxwbox';

export function StagingBanner() {
  return (
    <div
      role="note"
      aria-label="Staging environment"
      data-testid="staging-banner"
      className="bg-[#FACC15] px-3 py-1.5 text-center text-[11px] leading-snug font-bold text-[#111827] sm:text-xs"
    >
      {SNXWBOX_BANNER_TEXT}
    </div>
  );
}
