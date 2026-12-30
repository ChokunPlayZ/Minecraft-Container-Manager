// Package api implements the HTTP REST API and static file serving for MCM.
package api

import (
	"context"
	"encoding/json"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"path"
	"path/filepath"
	"strings"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/backups"
	"github.com/mcm-panel/mcm/internal/buildinfo"
	"github.com/mcm-panel/mcm/internal/config"
	"github.com/mcm-panel/mcm/internal/db"
	"github.com/mcm-panel/mcm/internal/dns"
	"github.com/mcm-panel/mcm/internal/jars"
	"github.com/mcm-panel/mcm/internal/notifications"
	"github.com/mcm-panel/mcm/internal/panelupdate"
	"github.com/mcm-panel/mcm/internal/proxy"
	"github.com/mcm-panel/mcm/internal/schedules"
	"github.com/mcm-panel/mcm/internal/servers"
	"github.com/mcm-panel/mcm/internal/web"
)

// Server wires the API handlers and middleware together.
type Server struct {
	cfg           *config.Config
	db            *db.Store
	servers       *servers.Store
	backups       *backups.Store
	schedules     *schedules.Store
	scheduler     *schedules.Scheduler
	users         *auth.Users
	sessions      *auth.Manager
	passkeys      *auth.Passkeys
	webAuthn      *webauthn.WebAuthn
	ceremonies    *ceremonyStore
	jars          *jars.Resolver
	dns           *dns.Service
	proxy         *proxy.Service
	logger        *log.Logger
	notifications *notifications.Service
	panelUpdates  *panelupdate.Manager
	mux           *http.ServeMux
	loginLimit    *loginLimiter
}

// Config holds the dependencies required to build the API server.
type Options struct {
	Cfg           *config.Config
	DB            *db.Store
	Servers       *servers.Store
	Backups       *backups.Store
	Schedules     *schedules.Store
	Scheduler     *schedules.Scheduler // runs tasks on demand; nil disables manual runs
	Users         *auth.Users
	Sessions      *auth.Manager
	Passkeys      *auth.Passkeys
	WebAuthn      *webauthn.WebAuthn
	Jars          *jars.Resolver
	DNS           *dns.Service
	Logger        *log.Logger
	Notifications *notifications.Service
	PanelUpdates  *panelupdate.Manager
}

type ctxKey string

const (
	ctxUserID ctxKey = "userID"
	ctxUser   ctxKey = "user"
)

// New builds an http.Handler with all API routes registered.
func New(opts Options) http.Handler {
	if opts.Logger == nil {
		opts.Logger = log.Default()
	}
	if opts.Schedules == nil && opts.DB != nil {
		opts.Schedules = schedules.NewStore(opts.DB.DB)
	}
	if opts.Notifications == nil && opts.DB != nil {
		opts.Notifications = notifications.New(opts.DB.DB, opts.Logger)
	}
	if opts.Servers != nil && opts.Backups != nil {
		opts.Backups.SetDataCoordinator(opts.Servers.WithSnapshotData)
	}
	px := proxy.NewService()
	if opts.Servers != nil {
		opts.Servers.SetProxy(px)
	}
	s := &Server{
		cfg:           opts.Cfg,
		db:            opts.DB,
		servers:       opts.Servers,
		backups:       opts.Backups,
		schedules:     opts.Schedules,
		scheduler:     opts.Scheduler,
		users:         opts.Users,
		sessions:      opts.Sessions,
		passkeys:      opts.Passkeys,
		webAuthn:      opts.WebAuthn,
		ceremonies:    newCeremonyStore(),
		jars:          opts.Jars,
		dns:           opts.DNS,
		proxy:         px,
		logger:        opts.Logger,
		notifications: opts.Notifications,
		panelUpdates:  opts.PanelUpdates,
		mux:           http.NewServeMux(),
		loginLimit:    newLoginLimiter(loginDefaults(opts.Cfg)),
	}
	s.routes()
	return s.withMiddleware(s.mux)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/panel/update", s.requirePermission("panel.update", s.wrapJSON(s.handlePanelUpdateStatus)))
	s.mux.HandleFunc("POST /api/panel/update/check", s.requirePermission("panel.update", s.wrapJSON(s.handlePanelUpdateCheck)))
	s.mux.HandleFunc("POST /api/panel/update", s.requirePermission("panel.update", s.wrapJSON(s.handlePanelUpdateStart)))
	s.mux.HandleFunc("GET /api/notifications/discord", s.requirePermission("settings.manage", s.wrapJSON(s.handleGetDiscord)))
	s.mux.HandleFunc("PUT /api/notifications/discord", s.requirePermission("settings.manage", s.wrapJSON(s.handlePutDiscord)))
	s.mux.HandleFunc("POST /api/notifications/discord/test", s.requirePermission("settings.manage", s.wrapJSON(s.handleTestDiscord)))
	// Health and readiness (unauthenticated).
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /readyz", s.handleReadyz)

	// Auth and onboarding.
	s.mux.HandleFunc("GET /api/auth/csrf", s.wrapJSON(s.handleCSRF))
	s.mux.HandleFunc("GET /api/onboarding/status", s.wrapJSON(s.handleOnboardingStatus))
	s.mux.HandleFunc("POST /api/onboarding", s.wrapJSON(s.handleOnboarding))
	s.mux.HandleFunc("POST /api/auth/login", s.wrapJSON(s.handleLogin))
	s.mux.HandleFunc("POST /api/auth/logout", s.requireAuth(s.wrapJSON(s.handleLogout)))
	s.mux.HandleFunc("GET /api/auth/me", s.requireAuth(s.wrapJSON(s.handleMe)))

	// TOTP two-factor authentication.
	s.mux.HandleFunc("GET /api/auth/totp", s.requireAuth(s.wrapJSON(s.handleTOTPStatus)))
	s.mux.HandleFunc("POST /api/auth/totp/enroll", s.requireAuth(s.wrapJSON(s.handleTOTPEnroll)))
	s.mux.HandleFunc("POST /api/auth/totp/enroll/confirm", s.requireAuth(s.wrapJSON(s.handleTOTPConfirm)))
	s.mux.HandleFunc("POST /api/auth/totp/disable", s.requireAuth(s.wrapJSON(s.handleTOTPDisable)))

	// Passkey (WebAuthn) enrollment and login.
	s.mux.HandleFunc("POST /api/passkey/register/begin", s.requireAuth(s.wrapJSON(s.handlePasskeyRegisterBegin)))
	s.mux.HandleFunc("POST /api/passkey/register/finish", s.requireAuth(s.wrapJSON(s.handlePasskeyRegisterFinish)))
	s.mux.HandleFunc("GET /api/passkey", s.requireAuth(s.wrapJSON(s.handlePasskeyList)))
	s.mux.HandleFunc("DELETE /api/passkey", s.requireAuth(s.wrapJSON(s.handlePasskeyDelete)))
	s.mux.HandleFunc("POST /api/passkey/login/begin", s.wrapJSON(s.handlePasskeyLoginBegin))
	s.mux.HandleFunc("POST /api/passkey/login/finish", s.wrapJSON(s.handlePasskeyLoginFinish))

	// Servers.
	s.mux.HandleFunc("GET /api/servers", s.requirePermission("servers.view", s.wrapJSON(s.handleListServers)))
	s.mux.HandleFunc("POST /api/servers", s.requirePermission("servers.create", s.wrapJSON(s.handleCreateServer)))
	s.mux.HandleFunc("POST /api/servers/import", s.requirePermission("servers.create", s.wrapJSON(s.handleImportServer)))
	s.mux.HandleFunc("GET /api/servers/{id}", s.requirePermission("servers.view", s.wrapJSON(s.handleGetServer)))
	s.mux.HandleFunc("PATCH /api/servers/{id}", s.requirePermission("servers.edit", s.wrapJSON(s.handleUpdateServer)))
	s.mux.HandleFunc("DELETE /api/servers/{id}", s.requirePermission("servers.delete", s.wrapJSON(s.handleDeleteServer)))
	s.mux.HandleFunc("POST /api/servers/{id}/start", s.requirePermission("servers.power", s.wrapJSON(s.handleServerAction("start"))))
	s.mux.HandleFunc("POST /api/servers/{id}/stop", s.requirePermission("servers.power", s.wrapJSON(s.handleServerAction("stop"))))
	s.mux.HandleFunc("POST /api/servers/{id}/kill", s.requirePermission("servers.power", s.wrapJSON(s.handleServerAction("kill"))))
	s.mux.HandleFunc("POST /api/servers/{id}/restart", s.requirePermission("servers.power", s.wrapJSON(s.handleServerAction("restart"))))
	s.mux.HandleFunc("POST /api/servers/{id}/recreate", s.requirePermission("servers.rebuild", s.wrapJSON(s.handleRecreateServer)))
	s.mux.HandleFunc("GET /api/servers/{id}/status", s.requirePermission("servers.view", s.wrapJSON(s.handleServerStatus)))
	s.mux.HandleFunc("GET /api/servers/{id}/stats", s.requirePermission("performance.read", s.wrapJSON(s.handleServerStats)))
	s.mux.HandleFunc("GET /api/servers/{id}/performance", s.requirePermission("performance.read", s.wrapJSON(s.handlePerformanceHistory)))
	s.mux.HandleFunc("PUT /api/servers/{id}/performance/settings", s.requirePermission("performance.manage", s.wrapJSON(s.handlePerformanceCollection)))
	s.mux.HandleFunc("POST /api/servers/{id}/performance/spark", s.requirePermission("performance.manage", s.wrapJSON(s.handleCaptureSparkReport)))
	s.mux.HandleFunc("GET /api/servers/{id}/console", s.requirePermission("console.read", s.handleServerConsole))
	s.mux.HandleFunc("POST /api/servers/{id}/console/command", s.requirePermission("console.write", s.wrapJSON(s.handleServerConsoleCommand)))
	s.mux.HandleFunc("GET /api/servers/{id}/install", s.requirePermission("servers.view", s.wrapJSON(s.handleInstall(false))))
	s.mux.HandleFunc("POST /api/servers/{id}/install", s.requirePermission("servers.rebuild", s.wrapJSON(s.handleInstall(true))))
	s.mux.HandleFunc("GET /api/servers/{id}/export", s.requirePermission("servers.export", s.handleExportServer))
	s.mux.HandleFunc("POST /api/servers/{id}/copy", s.requirePermission("servers.copy", s.wrapJSON(s.handleCopyServer)))

	// Server management (players, ops, mods/plugins).
	s.mux.HandleFunc("GET /api/servers/{id}/players", s.requirePermission("players.read", s.wrapJSON(s.handleListPlayers)))
	s.mux.HandleFunc("GET /api/servers/{id}/players/data", s.requirePermission("files.read", s.wrapJSON(s.handleListPlayerData)))
	s.mux.HandleFunc("POST /api/servers/{id}/players/{name}/command", s.requirePermission("players.manage", s.wrapJSON(s.handleRunPlayerCommand)))
	s.mux.HandleFunc("GET /api/servers/{id}/ops", s.requirePermission("players.read", s.wrapJSON(s.handleListOps)))
	s.mux.HandleFunc("POST /api/servers/{id}/ops", s.requirePermission("ops.manage", s.wrapJSON(s.handleAddOP)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/ops/{name}", s.requirePermission("ops.manage", s.wrapJSON(s.handleRemoveOP)))
	s.mux.HandleFunc("GET /api/servers/{id}/whitelist", s.requirePermission("players.read", s.wrapJSON(s.handleListWhitelist)))
	s.mux.HandleFunc("POST /api/servers/{id}/whitelist", s.requirePermission("whitelist.manage", s.wrapJSON(s.handleAddWhitelist)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/whitelist/{name}", s.requirePermission("whitelist.manage", s.wrapJSON(s.handleRemoveWhitelist)))
	s.mux.HandleFunc("GET /api/servers/{id}/mods", s.requirePermission("mods.read", s.wrapJSON(s.handleListMods)))
	s.mux.HandleFunc("GET /api/servers/{id}/mods/updates", s.requirePermission("mods.read", s.wrapJSON(s.handleGetModUpdates)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods/updates/check", s.requirePermission("mods.manage", s.wrapJSON(s.handleCheckModUpdates)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods/batch-update", s.requirePermission("mods.manage", s.wrapJSON(s.handleBatchUpdateMods)))
	s.mux.HandleFunc("GET /api/servers/{id}/mods/upgrade-check", s.requirePermission("mods.read", s.wrapJSON(s.handleCheckVersionUpgrade)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods/upgrade-apply", s.requirePermission("mods.manage", s.wrapJSON(s.handleApplyVersionUpgrade)))
	s.mux.HandleFunc("GET /api/servers/{id}/mods/{name}/versions", s.requirePermission("mods.read", s.wrapJSON(s.handleGetModVersions)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods/{name}/update", s.requirePermission("mods.manage", s.wrapJSON(s.handleUpdateMod)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods", s.requirePermission("mods.manage", s.wrapJSON(s.handleUploadMod)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods/download", s.requirePermission("mods.manage", s.wrapJSON(s.handleDownloadMod)))
	s.mux.HandleFunc("PATCH /api/servers/{id}/mods/{name}", s.requirePermission("mods.manage", s.wrapJSON(s.handleSetModEnabled)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/mods/{name}", s.requirePermission("mods.manage", s.wrapJSON(s.handleDeleteMod)))
	s.mux.HandleFunc("POST /api/servers/{id}/mods/sanitize-client-only", s.requirePermission("mods.manage", s.wrapJSON(s.handleSanitizeClientMods)))

	// Modpack management.
	s.mux.HandleFunc("POST /api/modpack/inspect", s.requirePermission("servers.view", s.wrapJSON(s.handleInspectModpack)))
	s.mux.HandleFunc("GET /api/servers/{id}/modpack", s.requirePermission("mods.read", s.wrapJSON(s.handleGetInstalledModpack)))
	s.mux.HandleFunc("POST /api/servers/{id}/modpack/inspect", s.requirePermission("mods.read", s.wrapJSON(s.handleInspectModpack)))
	s.mux.HandleFunc("POST /api/servers/{id}/modpack/install", s.requirePermission("mods.manage", s.wrapJSON(s.handleInstallModpack)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/modpack", s.requirePermission("mods.manage", s.wrapJSON(s.handleUninstallModpack)))

	// Server tasks (modpack installs, zipping, etc.)
	s.mux.HandleFunc("GET /api/servers/{id}/schedules", s.requirePermission("schedules.read", s.wrapJSON(s.handleListSchedules)))
	s.mux.HandleFunc("POST /api/servers/{id}/schedules", s.requirePermission("schedules.manage", s.wrapJSON(s.handleCreateSchedule)))
	s.mux.HandleFunc("PUT /api/servers/{id}/schedules/{scheduleId}", s.requirePermission("schedules.manage", s.wrapJSON(s.handleUpdateSchedule)))
	s.mux.HandleFunc("PATCH /api/servers/{id}/schedules/{scheduleId}", s.requirePermission("schedules.manage", s.wrapJSON(s.handleToggleSchedule)))
	s.mux.HandleFunc("POST /api/servers/{id}/schedules/{scheduleId}/run", s.requirePermission("schedules.manage", s.wrapJSON(s.handleRunSchedule)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/schedules/{scheduleId}", s.requirePermission("schedules.manage", s.wrapJSON(s.handleDeleteSchedule)))
	s.mux.HandleFunc("GET /api/servers/{id}/tasks/progress", s.requirePermission("servers.view", s.wrapJSON(s.handleTaskProgress)))
	s.mux.HandleFunc("GET /api/servers/{id}/tasks/events", s.requirePermission("servers.view", s.handleTaskEvents))

	s.mux.HandleFunc("GET /api/servers/{id}/properties", s.requirePermission("files.read", s.wrapJSON(s.handleGetProperties)))
	s.mux.HandleFunc("PUT /api/servers/{id}/properties", s.requirePermission("servers.edit", s.wrapJSON(s.handleSaveProperties)))

	// Java world library, generation settings and chunk maintenance.
	s.mux.HandleFunc("GET /api/servers/{id}/worlds", s.requirePermission("worlds.read", s.wrapJSON(s.handleListWorlds)))
	s.mux.HandleFunc("POST /api/servers/{id}/worlds", s.requirePermission("worlds.manage", s.wrapJSON(s.handleSaveWorld(true))))
	s.mux.HandleFunc("POST /api/servers/{id}/worlds/import", s.requirePermission("worlds.manage", s.wrapJSON(s.handleImportWorld)))
	s.mux.HandleFunc("PUT /api/servers/{id}/worlds/{world}", s.requirePermission("worlds.manage", s.wrapJSON(s.handleSaveWorld(false))))
	s.mux.HandleFunc("DELETE /api/servers/{id}/worlds/{world}", s.requirePermission("worlds.manage", s.wrapJSON(s.handleDeleteWorld)))
	s.mux.HandleFunc("POST /api/servers/{id}/worlds/{world}/activate", s.requirePermission("worlds.manage", s.wrapJSON(s.handleActivateWorld)))
	s.mux.HandleFunc("GET /api/servers/{id}/worlds/{world}/export", s.requirePermission("worlds.export", s.handleExportWorld))
	s.mux.HandleFunc("GET /api/servers/{id}/worlds/{world}/regions", s.requirePermission("worlds.read", s.wrapJSON(s.handleWorldRegions)))
	s.mux.HandleFunc("GET /api/servers/{id}/worlds/{world}/chunks", s.requirePermission("worlds.read", s.wrapJSON(s.handleWorldChunks)))
	s.mux.HandleFunc("POST /api/servers/{id}/worlds/{world}/chunks/reset", s.requirePermission("worlds.manage", s.wrapJSON(s.handleResetWorldChunks)))

	// External catalog proxy.
	s.mux.HandleFunc("GET /api/proxy", s.requirePermission("servers.view", s.handleProxy))
	s.mux.HandleFunc("POST /api/proxy", s.requirePermission("servers.view", s.handleProxy))
	s.mux.HandleFunc("GET /api/curseforge/settings", s.requireAnyPermission(s.wrapJSON(s.handleGetCurseForgeSettings), "servers.view", "servers.create", "settings.manage"))
	s.mux.HandleFunc("PUT /api/curseforge/settings", s.requirePermission("settings.manage", s.wrapJSON(s.handlePutCurseForgeSettings)))
	s.mux.HandleFunc("GET /api/curseforge/{path...}", s.requireAnyPermission(s.handleCurseForge, "servers.view", "servers.create"))
	s.mux.HandleFunc("POST /api/curseforge/{path...}", s.requireAnyPermission(s.handleCurseForge, "servers.view", "servers.create"))

	// Saved server logs, including compressed logs and tar archive members.
	s.mux.HandleFunc("GET /api/servers/{id}/logs", s.requirePermission("logs.read", s.wrapJSON(s.handleListLogs)))
	s.mux.HandleFunc("GET /api/servers/{id}/logs/content", s.requirePermission("logs.read", s.wrapJSON(s.handleReadLog)))

	// File manager.
	s.mux.HandleFunc("GET /api/servers/{id}/files", s.requirePermission("files.read", s.wrapJSON(s.handleListFiles)))
	s.mux.HandleFunc("GET /api/servers/{id}/files/download", s.requirePermission("files.read", s.handleDownloadFile))
	s.mux.HandleFunc("GET /api/servers/{id}/files/content", s.requirePermission("files.read", s.wrapJSON(s.handleReadFileContent)))
	s.mux.HandleFunc("GET /api/servers/{id}/files/nbt", s.requirePermission("files.read", s.wrapJSON(s.handleReadNBT)))
	s.mux.HandleFunc("PUT /api/servers/{id}/files/nbt", s.requirePermission("files.write", s.wrapJSON(s.handleWriteNBT)))
	s.mux.HandleFunc("PUT /api/servers/{id}/files/content", s.requirePermission("files.write", s.wrapJSON(s.handleWriteFileContent)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/upload", s.requirePermission("files.write", s.wrapJSON(s.handleUploadFile)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/archive", s.requirePermission("files.write", s.wrapJSON(s.handleArchiveFile)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/unzip", s.requirePermission("files.write", s.wrapJSON(s.handleUnzipFile)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/from_url", s.requirePermission("files.write", s.wrapJSON(s.handleDownloadFromURL)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/files", s.requirePermission("files.delete", s.wrapJSON(s.handleDeleteFile)))
	s.mux.HandleFunc("GET /api/servers/{id}/files/versions", s.requirePermission("files.read", s.wrapJSON(s.handleListFileVersions)))
	s.mux.HandleFunc("GET /api/servers/{id}/files/versions/{version}", s.requirePermission("files.read", s.wrapJSON(s.handleReadFileVersion)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/copy", s.requirePermission("files.write", s.wrapJSON(s.handleTransferFiles(false))))
	s.mux.HandleFunc("POST /api/servers/{id}/files/move", s.requirePermission("files.write", s.wrapJSON(s.handleTransferFiles(true))))
	s.mux.HandleFunc("GET /api/servers/{id}/files/trash", s.requirePermission("files.read", s.wrapJSON(s.handleListTrash)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/trash", s.requirePermission("files.delete", s.wrapJSON(s.handleTrashFiles)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/trash/restore", s.requirePermission("files.write", s.wrapJSON(s.handleRestoreTrash)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/files/trash/{trashId}", s.requirePermission("files.delete", s.wrapJSON(s.handlePurgeTrash)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/mkdir", s.requirePermission("files.write", s.wrapJSON(s.handleMkdir)))
	s.mux.HandleFunc("POST /api/servers/{id}/files/rename", s.requirePermission("files.write", s.wrapJSON(s.handleRenameFile)))

	// Backups.
	s.mux.HandleFunc("POST /api/servers/{id}/backup", s.requirePermission("backups.create", s.wrapJSON(s.handleBackupServer)))
	s.mux.HandleFunc("GET /api/servers/{id}/backups", s.requirePermission("backups.read", s.wrapJSON(s.handleListBackups)))
	s.mux.HandleFunc("GET /api/servers/{id}/backups/retention", s.requirePermission("backups.read", s.wrapJSON(s.handleBackupRetention)))
	s.mux.HandleFunc("PUT /api/servers/{id}/backups/retention", s.requirePermission("backups.delete", s.wrapJSON(s.handleBackupRetention)))
	s.mux.HandleFunc("POST /api/servers/{id}/backups/cleanup", s.requirePermission("backups.delete", s.wrapJSON(s.handleBackupCleanup)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/backups/trash", s.requirePermission("backups.delete", s.wrapJSON(s.handleBackupCleanup)))
	s.mux.HandleFunc("GET /api/servers/{id}/backups/progress", s.requirePermission("backups.read", s.wrapJSON(s.handleBackupProgress)))
	s.mux.HandleFunc("GET /api/servers/{id}/backups/events", s.requirePermission("backups.read", s.handleBackupEvents))
	s.mux.HandleFunc("POST /api/servers/{id}/backups/upload", s.requirePermission("backups.create", s.wrapJSON(s.handleUploadBackup)))
	s.mux.HandleFunc("POST /api/servers/{id}/restore/{backupId}", s.requirePermission("backups.restore", s.wrapJSON(s.handleRestoreBackup)))
	s.mux.HandleFunc("DELETE /api/backups/{backupId}", s.requirePermission("backups.delete", s.wrapJSON(s.handleDeleteBackup)))
	s.mux.HandleFunc("POST /api/backups/{backupId}/recover", s.requirePermission("backups.delete", s.wrapJSON(s.handleBackupRecover)))
	s.mux.HandleFunc("PATCH /api/backups/{backupId}/protect", s.requirePermission("backups.delete", s.wrapJSON(s.handleBackupProtect)))
	s.mux.HandleFunc("DELETE /api/backups/{backupId}/purge", s.requirePermission("backups.delete", s.wrapJSON(s.handleBackupPurge)))
	s.mux.HandleFunc("GET /api/backups/{backupId}/download", s.requirePermission("backups.download", s.handleDownloadBackup))

	// Jars and Java runtime.
	s.mux.HandleFunc("GET /api/system/java-versions", s.requirePermission("servers.view", s.wrapJSON(s.handleSystemJavaVersions)))
	s.mux.HandleFunc("GET /api/system/capacity", s.requirePermission("system.read", s.wrapJSON(s.handleHostCapacity)))
	s.mux.HandleFunc("GET /api/jars/{kind}/versions", s.requirePermission("servers.view", s.wrapJSON(s.handleJarVersions)))
	s.mux.HandleFunc("GET /api/jars/{kind}/versions/{v}/builds", s.requirePermission("servers.view", s.wrapJSON(s.handleJarBuilds)))

	// User management.
	s.mux.HandleFunc("GET /api/permissions", s.requirePermission("users.manage", s.wrapJSON(s.handlePermissionCatalog)))
	s.mux.HandleFunc("GET /api/users", s.requirePermission("users.manage", s.wrapJSON(s.handleListUsers)))
	s.mux.HandleFunc("POST /api/users", s.requirePermission("users.manage", s.wrapJSON(s.handleCreateUser)))
	s.mux.HandleFunc("PATCH /api/users/{id}", s.requireAuth(s.wrapJSON(s.handleUpdateUser)))
	s.mux.HandleFunc("DELETE /api/users/{id}", s.requirePermission("users.manage", s.wrapJSON(s.handleDeleteUser)))

	// Ports and settings.
	s.mux.HandleFunc("GET /api/ports/available", s.requirePortAccess(s.wrapJSON(s.handleAvailablePorts)))
	s.mux.HandleFunc("GET /api/ports/check", s.requirePortAccess(s.wrapJSON(s.handleCheckPort)))
	s.mux.HandleFunc("GET /api/settings", s.requirePermission("settings.manage", s.wrapJSON(s.handleGetSettings)))
	s.mux.HandleFunc("GET /api/updates", s.requireAnyPermission(s.wrapJSON(s.handleGetUpdateChecker), "servers.view", "updates.manage"))
	s.mux.HandleFunc("PUT /api/updates/settings", s.requirePermission("updates.manage", s.wrapJSON(s.handlePutUpdateChecker)))
	s.mux.HandleFunc("POST /api/updates/check", s.requirePermission("updates.manage", s.wrapJSON(s.handleCheckUpdates)))
	s.mux.HandleFunc("PUT /api/settings", s.requirePermission("settings.manage", s.wrapJSON(s.handlePutSettings)))
	s.mux.HandleFunc("GET /api/settings/backup-destination", s.requirePermission("settings.manage", s.wrapJSON(s.handleBackupDestination)))
	s.mux.HandleFunc("PUT /api/settings/backup-destination", s.requirePermission("settings.manage", s.wrapJSON(s.handleBackupDestination)))
	s.mux.HandleFunc("GET /api/docker/status", s.requirePermission("system.read", s.wrapJSON(s.handleDockerStatus)))
	s.mux.HandleFunc("GET /api/runtime/status", s.requirePermission("system.read", s.wrapJSON(s.handleDockerStatus)))

	// DNS publishing.
	s.mux.HandleFunc("GET /api/dns", s.requirePermission("settings.manage", s.wrapJSON(s.handleListDNS)))
	s.mux.HandleFunc("POST /api/dns/test", s.requirePermission("settings.manage", s.wrapJSON(s.handleTestDNS)))
	s.mux.HandleFunc("GET /api/servers/{id}/dns", s.requirePermission("dns.read", s.wrapJSON(s.handleGetServerDNS)))
	s.mux.HandleFunc("POST /api/servers/{id}/dns", s.requirePermission("dns.manage", s.wrapJSON(s.handlePublishDNS)))
	s.mux.HandleFunc("DELETE /api/servers/{id}/dns", s.requirePermission("dns.manage", s.wrapJSON(s.handleRemoveDNS)))

	// Static frontend.
	s.mux.HandleFunc("/", s.handleStatic)
}

func (s *Server) withMiddleware(next http.Handler) http.Handler {
	commit := buildinfo.Current().Commit
	var h http.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-MCM-Build-Commit", commit)
		if !csrfExempt(r) && !csrfTokenValid(r) {
			writeError(w, http.StatusForbidden, "csrf_missing", "missing or invalid CSRF token")
			return
		}
		next.ServeHTTP(w, r)
	})
	h = s.rateLimit(h)
	return s.logRequests(h)
}

// csrfExempt reports whether a request is allowed to skip CSRF validation.
// Only safe (read) methods and the unauthenticated onboarding/login endpoints
// are exempt.
func csrfExempt(r *http.Request) bool {
	if csrfSafeMethods[r.Method] {
		return true
	}
	return csrfExemptPaths[r.URL.Path]
}

// csrfTokenValid verifies the double-submit cookie matches the header token.
func csrfTokenValid(r *http.Request) bool {
	cookie, err := r.Cookie(CSRFCookieName)
	if err != nil {
		return false
	}
	return csrfTokenMatches(cookie.Value, r.Header.Get(csrfHeaderName))
}

func (s *Server) wrapJSON(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		h(w, r)
	}
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(auth.CookieName)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
			return
		}
		userID, err := s.sessions.Validate(r.Context(), cookie.Value)
		if err != nil {
			http.SetCookie(w, &http.Cookie{Name: auth.CookieName, Value: "", MaxAge: -1, Path: "/"})
			writeError(w, http.StatusUnauthorized, "unauthorized", "session is invalid or expired")
			return
		}
		user, err := s.users.GetByID(r.Context(), userID)
		if err != nil || user.Disabled {
			clearSessionCookie(w)
			writeError(w, http.StatusUnauthorized, "unauthorized", "account is unavailable")
			return
		}
		ctx := context.WithValue(r.Context(), ctxUserID, userID)
		ctx = context.WithValue(ctx, ctxUser, user)
		next(w, r.WithContext(ctx))
	}
}

// logUpstream records the underlying upstream-provider failure before it is
// flattened into a generic 502 response. This keeps the specific provider URL
// and reason (status code, network error, parse failure) in the backend logs
// for diagnostics. It no-ops when no logger is configured (tests construct
// Server directly).
func (s *Server) logUpstream(err error, r *http.Request) {
	if s.logger == nil {
		return
	}
	if r != nil {
		s.logger.Printf("upstream provider failure method=%s path=%s err=%v", r.Method, r.URL.Path, err)
		return
	}
	s.logger.Printf("upstream provider failure err=%v", err)
}

func (s *Server) currentUserID(r *http.Request) string {
	if v, ok := r.Context().Value(ctxUserID).(string); ok {
		return v
	}
	return ""
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeError(w, http.StatusNotFound, "not_found", "route not found")
		return
	}
	sub, err := fs.Sub(web.Dist, "dist")
	if err != nil {
		http.Error(w, "embedded frontend unavailable", http.StatusInternalServerError)
		return
	}
	serveFrontend(w, r, sub)
}

func serveFrontend(w http.ResponseWriter, r *http.Request, sub fs.FS) {
	path := strings.TrimPrefix(r.URL.Path, "/")
	if path == "" {
		path = "index.html"
	}
	if _, err := fs.Stat(sub, path); err != nil {
		// SPA fallback: serve index.html for client-side navigation routes.
		// Resource-looking paths (with a file extension) that are missing are
		// genuine 404s, not navigation routes; do not soft-404 them.
		if isAssetPath(r.URL.Path) {
			http.NotFound(w, r)
			return
		}
		path = "index.html"
	}
	data, err := fs.ReadFile(sub, path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if ct := mime.TypeByExtension(filepath.Ext(path)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if path == "index.html" {
		// The entry document must not outlive the embedded frontend build.
		w.Header().Set("Cache-Control", "no-store")
	}
	_, _ = w.Write(data)
}

// isAssetPath reports whether a request path looks like a static resource (a
// path whose base name has a file extension) as opposed to a client-side
// navigation route. Navigation routes are the only ones that should receive
// the SPA index.html fallback.
func isAssetPath(p string) bool {
	return strings.Contains(path.Base(p), ".")
}

type apiError struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		// Command is a shell command that fixes the problem.
		Command string `json:"command,omitempty"`
	} `json:"error"`
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeErrorCommand(w, status, code, message, "")
}

func writeErrorCommand(w http.ResponseWriter, status int, code, message, command string) {
	w.Header().Set("Content-Type", "application/json")
	e := apiError{}
	e.Error.Code = code
	e.Error.Message = message
	e.Error.Command = command
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(e)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, v any) error {
	return decodeJSONLimit(w, r, v, 1<<20)
}
func decodeJSONLimit(w http.ResponseWriter, r *http.Request, v any, limit int64) error {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	return dec.Decode(v)
}
