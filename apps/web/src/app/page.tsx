import { Suspense } from 'react';
import { DropMeshApp } from '@/components/DropMeshApp';

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center text-sm text-[var(--ink-secondary)]">
          Initializing DropMesh...
        </div>
      }
    >
      <DropMeshApp />
    </Suspense>
  );
}
