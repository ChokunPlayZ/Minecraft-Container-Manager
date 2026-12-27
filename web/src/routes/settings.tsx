import { usePermissions } from '../lib/auth';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { Bell, Flame, Globe, HardDrive, Network, RefreshCw } from 'lucide-react';
import { AppShell } from '../components/app-shell';
import { RequireAuth } from '../components/require-auth';
import { BackupDestinationSettings } from '../components/backup-destination-settings';
import { SettingsTabs } from '../components/settings-tabs';
import { DNSSettingsCard } from '../components/dns-settings';
import { PortPoolSettingsCard } from '../components/port-pool-settings';
import { DiscordNotificationSettings } from '../components/discord-notification-settings';
import { UpdateCheckerSettings } from '../components/update-checker-settings';
import { PanelUpdateSettings } from '../components/panel-update-settings';
import { CurseForgeSettings } from '../components/curseforge-settings';

const tabs = [
  { id: 'updates', label: 'Updates', icon: RefreshCw },
  { id: 'dns', label: 'DNS Providers', icon: Globe },
  { id: 'ports', label: 'Port Pool', icon: Network },
  { id: 'storage', label: 'Storage', icon: HardDrive },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'curseforge', label: 'CurseForge', icon: Flame },
] as const;

type AppSettingsTab = typeof tabs[number]['id'];

export const Route = createFileRoute('/settings')({
  validateSearch: (search: Record<string, unknown>): { tab: AppSettingsTab | 'account' } => ({
    tab: search.tab === 'account' ? 'account'
      : tabs.find((tab) => tab.id === search.tab)?.id ?? 'updates',
  }),
  beforeLoad: ({ search }) => {
    if (search.tab === 'account') {
      throw redirect({ to: '/user-settings', search: { ...search, tab: 'account' }, replace: true });
    }
  },
  component: AppSettingsRoute,
});

function AppSettingsRoute() {
  const can = usePermissions();
  const availableTabs = tabs.filter((tab) => tab.id === 'updates' ? can('panel.update') || can('updates.manage') : can('settings.manage'));
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const activeTab = availableTabs.find((tab) => tab.id === search.tab)?.id ?? availableTabs[0]?.id;

  return (
    <RequireAuth>
      <AppShell>
        <div className="page-heading">
          <div>
            <h1 className="page-title">App Settings</h1>
            <p className="page-description">Manage shared settings for this installation. Changes apply to all users.</p>
          </div>
        </div>
        {!activeTab && <p role="status" className="text-sm text-muted-foreground">An administrator can grant access to shared settings.</p>}
        {activeTab && <><SettingsTabs
          id="app-settings"
          label="App settings sections"
          tabs={availableTabs}
          activeTab={activeTab}
          onTabChange={(tab) => void navigate({ search: (previous) => ({ ...previous, tab }) })}
        />
        <div id="app-settings-panel" role="tabpanel" aria-labelledby={`app-settings-tab-${activeTab}`} tabIndex={0}>
          {activeTab === 'dns' ? (
            <div className="max-w-3xl"><DNSSettingsCard /></div>
          ) : activeTab === 'updates' ? (
            <div className="max-w-3xl space-y-6">{can('panel.update') && <PanelUpdateSettings />}{can('updates.manage') && <UpdateCheckerSettings />}</div>
          ) : activeTab === 'storage' ? (
            <div className="max-w-3xl"><BackupDestinationSettings /></div>
          ) : activeTab === 'notifications' ? (
            <div className="max-w-3xl"><DiscordNotificationSettings /></div>
          ) : activeTab === 'curseforge' ? (
            <div className="max-w-3xl"><CurseForgeSettings /></div>
          ) : (
            <div className="max-w-3xl"><PortPoolSettingsCard /></div>
          )}
        </div></>}
      </AppShell>
    </RequireAuth>
  );
}
