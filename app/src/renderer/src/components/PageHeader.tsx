import { t } from '../i18n';

interface Props {
  title: string;
  /** Not shown: page titles stand alone (owner 2026-12-10). Kept so callers need no change. */
  subtitle?: string;
  right?: React.ReactNode;
  /** Where this page sits (e.g. the deploy job). Shown under the heading, never above it. */
  breadcrumb?: React.ReactNode;
}

/**
 * Page heading per the Sentinel Design Standard: plain white capitals, nothing above it
 * (rule 4). Sizes stay the app's own compact ones (owner 2026-12-10). The row has one fixed
 * height and centres its content, so the title sits in the same place on every page whether
 * or not there are buttons beside it.
 */
export function PageHeader({ title, right, breadcrumb }: Props) {
  return (
    <header className="page-header page-heading-divider">
      <div>
        <h1 className="page-title">{t(title)}</h1>
        {breadcrumb && (
          <div className="text-[12px]" style={{ color: 'var(--text-dim)', marginTop: 3 }}>
            {breadcrumb}
          </div>
        )}
      </div>
      {right && <div className="flex items-center gap-2 flex-wrap justify-end">{right}</div>}
    </header>
  );
}
