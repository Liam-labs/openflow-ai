'use client';

import { LayoutGrid, Globe, Server, FileText } from 'lucide-react';

export type TabType = 'apps' | 'sites' | 'servers' | 'docs';

interface TabNavigationProps {
  activeTab: TabType;
  onTabChange: (tab: TabType) => void;
  appCount: number;
  siteCount: number;
  serverCount: number;
  docsCount: number;
}

const tabs: { id: TabType; label: string; icon: typeof LayoutGrid }[] = [
  { id: 'apps', label: 'Apps', icon: LayoutGrid },
  { id: 'sites', label: 'Sites', icon: Globe },
  { id: 'servers', label: 'Systems', icon: Server },
  { id: 'docs', label: 'Docs', icon: FileText },
];

export function TabNavigation({
  activeTab,
  onTabChange,
  appCount,
  siteCount,
  serverCount,
  docsCount,
}: TabNavigationProps) {
  const getCounts = (tab: TabType): number => {
    switch (tab) {
      case 'apps':       return appCount;
      case 'sites':      return siteCount;
      case 'servers':    return serverCount;
      case 'docs':       return docsCount;
    }
  };

  return (
    <nav className="tab-nav" aria-label="Operations sections">
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const count = getCounts(tab.id);
        const isActive = activeTab === tab.id;

        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => onTabChange(tab.id)}
            aria-current={isActive ? 'page' : undefined}
            className={`tab-item ${isActive ? 'active' : ''}`}
          >
            <span className="flex items-center gap-2">
              <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{tab.label}</span>
              {count > 0 && (
                <span className="tab-item__count">{count}</span>
              )}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
