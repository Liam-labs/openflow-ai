'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ListChecks, PanelLeftClose, PanelLeftOpen, PanelsTopLeft } from 'lucide-react';
import { DockPanel } from './DockPanel';
import styles from './ArtifactPanel.module.css';

interface Props {
  id: string;
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onCollapse: () => void;
  onBack?: () => void;
  activeKey?: string;
  activeTitle?: string;
  rail?: ReactNode;
  railOpen?: boolean;
  onToggleRail?: () => void;
  onCloseRail?: () => void;
  viewer?: ReactNode;
  manage?: ReactNode;
  onManage?: () => void;
}

export function ArtifactPanel({
  id,
  visible,
  maximized,
  onMaximize,
  onCollapse,
  onBack,
  activeKey,
  activeTitle,
  rail,
  railOpen = true,
  onToggleRail,
  onCloseRail,
  viewer,
  manage,
  onManage,
}: Props) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [activeKey]);

  const controls = (
    <div className={styles.dockControls} data-a="artifact-panel-header">
      {rail && !manage && onToggleRail && (
        <button
          type="button"
          className={styles.railToggle}
          onClick={onToggleRail}
          aria-expanded={railOpen}
          aria-pressed={railOpen}
          aria-label={railOpen ? 'Hide artifacts list' : 'Show artifacts list'}
          title={railOpen ? 'Hide artifacts list' : 'Show artifacts list'}
          data-a="artifact-rail-toggle"
        >
          {railOpen ? <PanelLeftClose size={16} aria-hidden="true" /> : <PanelLeftOpen size={16} aria-hidden="true" />}
          <span className={styles.railToggleLabel}>Artifacts</span>
        </button>
      )}
      {onManage && (
        <button
          type="button"
          onClick={onManage}
          aria-pressed={!!manage}
          aria-label="Manage artifacts"
          title="Manage artifacts: archive, restore and delete"
          data-a="artifact-manage-open"
        >
          <ListChecks size={18} aria-hidden="true" />
        </button>
      )}
    </div>
  );

  return (
    <DockPanel
      id={id}
      name="artifacts"
      visible={visible}
      maximized={maximized}
      onMaximize={onMaximize}
      onClose={onCollapse}
      onBack={onBack}
      controls={controls}
      icon={<PanelsTopLeft size={17} aria-hidden="true" />}
    >
      {manage ? (
        <div className={styles.workspaceContent} data-a="artifact-manage-slot">
          {manage}
        </div>
      ) : (
        <div className={styles.workspaceShell} data-rail-open={railOpen ? 'true' : 'false'}>
          {rail && (
            <>
              <div
                className={styles.railBackdrop}
                aria-hidden="true"
                onClick={() => onCloseRail?.()}
              />
              <aside className={styles.rail} aria-label="Artifacts navigator" data-a="artifact-nav-rail">
                {rail}
              </aside>
            </>
          )}
          <div
            ref={content}
            className={styles.viewerStage}
            role="region"
            aria-label={activeTitle ?? 'Artifacts'}
          >
            {viewer ?? <p className={styles.notice}>No artifacts in this channel yet.</p>}
          </div>
        </div>
      )}
    </DockPanel>
  );
}
