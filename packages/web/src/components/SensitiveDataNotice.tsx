'use client';

import { HEALTH_NOTICE, PHOTO_NOTICE, useSensitiveFieldsEnabled } from '@/lib/sensitive-fields';
import { cn } from '@/lib/utils';

/**
 * Short notice by a free-text field or a photo upload, shown while the
 * data-minimisation setting is disabled (lib/sensitive-fields.ts).
 */
export function SensitiveDataNotice({
  kind = 'text', id, className,
}: { kind?: 'text' | 'photo'; id?: string; className?: string }) {
  const enabled = useSensitiveFieldsEnabled();
  if (enabled) return null;
  return (
    <p id={id} className={cn('text-xs text-muted-foreground', className)}>
      {kind === 'photo' ? PHOTO_NOTICE : HEALTH_NOTICE}
    </p>
  );
}
