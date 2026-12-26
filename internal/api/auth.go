package api

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/mcm-panel/mcm/internal/auth"
)

type onboardingRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

// handleOnboardingStatus reports whether the instance still needs its first
// admin account. The frontend checks this to route a fresh install to the
// onboarding screen instead of dead-ending on login.
func (s *Server) handleOnboardingStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	count, err := s.users.Count(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not check users")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"onboarding_required": count == 0})
}

func (s *Server) handleOnboarding(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	count, err := s.users.Count(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not check users")
		return
	}
	if count > 0 {
		writeError(w, http.StatusConflict, "onboarding_complete", "a user already exists")
		return
	}

	var req onboardingRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	req.Email = strings.ToLower(strings.TrimSpace(req.Email))
	if req.Email == "" || len(req.Password) < minPasswordLen {
		writeError(w, http.StatusBadRequest, "invalid_request", "email and a password of at least 8 characters are required")
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not hash password")
		return
	}
	user, err := s.users.CreateFirst(r.Context(), req.Email, hash)
	if errors.Is(err, auth.ErrOnboardingComplete) {
		writeError(w, http.StatusConflict, "onboarding_complete", "a user already exists")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not create user")
		return
	}
	if err := s.issueSession(w, r, user.ID); err != nil {
		// The account is committed, so a retry of onboarding would be refused.
		s.writeSessionError(w, r, err, "account created, but could not start a session; sign in to continue")
		return
	}
	writeJSON(w, http.StatusCreated, user)
}

type loginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
	TOTPCode string `json:"totp_code"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	ipKey := "ip:" + s.clientIP(r)
	now := time.Now()
	if ok, retryAfter := s.loginLimit.allow(ipKey, now); !ok {
		w.Header().Set("Retry-After", fmt.Sprintf("%d", int(retryAfter.Seconds())))
		writeError(w, http.StatusTooManyRequests, "rate_limited", "too many login attempts, try again later")
		return
	}

	var req loginRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	req.Email = strings.ToLower(strings.TrimSpace(req.Email))
	accountKey := "account:" + req.Email
	if ok, retry := s.loginLimit.allow(accountKey, now); !ok {
		w.Header().Set("Retry-After", fmt.Sprintf("%d", int(retry.Seconds())+1))
		writeError(w, http.StatusTooManyRequests, "rate_limited", "too many login attempts, try again later")
		return
	}
	user, err := s.users.GetByEmail(r.Context(), req.Email)
	if errors.Is(err, sql.ErrNoRows) {
		s.loginLimit.record(ipKey, true, now)
		s.loginLimit.record(accountKey, true, now)
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "invalid email or password")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not look up user")
		return
	}
	if err := auth.VerifyPassword(req.Password, user.PasswordHash); err != nil || user.Disabled {
		s.loginLimit.record(ipKey, true, now)
		s.loginLimit.record(accountKey, true, now)
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "invalid email or password")
		return
	}
	if user.TOTPEnabled {
		if req.TOTPCode == "" {
			writeJSON(w, http.StatusAccepted, map[string]bool{"2fa_required": true})
			return
		}
		if !auth.VerifyTOTP(user.TOTPSecret, req.TOTPCode, 1) {
			s.loginLimit.record(ipKey, true, now)
			s.loginLimit.record(accountKey, true, now)
			writeError(w, http.StatusUnauthorized, "invalid_credentials", "invalid or missing totp code")
			return
		}
	}
	s.loginLimit.record(ipKey, false, now)
	s.loginLimit.record(accountKey, false, now)
	if err := s.issueSession(w, r, user.ID); err != nil {
		s.writeSessionError(w, r, err, "could not start a session")
		return
	}
	writeJSON(w, http.StatusOK, user)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(auth.CookieName)
	if err == nil {
		_ = s.sessions.Delete(r.Context(), cookie.Value)
	}
	clearSessionCookie(w)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	userID := s.currentUserID(r)
	user, err := s.users.GetByID(r.Context(), userID)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized", "session invalid")
		return
	}
	writeJSON(w, http.StatusOK, user)
}

// issueSession stores a new session and sets its cookies. On error nothing has
// been written to w.
func (s *Server) issueSession(w http.ResponseWriter, r *http.Request, userID string) error {
	token, err := s.sessions.Create(r.Context(), userID)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     auth.CookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   s.secureCookies(),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(auth.SessionLifetime / time.Second),
	})
	// A missing CSRF cookie does not fail the sign-in: the session is already
	// valid, and the client fetches a token from /api/auth/csrf when it has none.
	if csrf, err := generateCSRFToken(); err == nil {
		http.SetCookie(w, &http.Cookie{
			Name:     CSRFCookieName,
			Value:    csrf,
			Path:     "/",
			Secure:   s.secureCookies(),
			SameSite: http.SameSiteLaxMode,
		})
	}
	return nil
}

func (s *Server) writeSessionError(w http.ResponseWriter, r *http.Request, err error, detail string) {
	if s.logger != nil {
		s.logger.Printf("create session failed path=%s err=%v", r.URL.Path, err)
	}
	writeError(w, http.StatusInternalServerError, "internal", detail)
}

func (s *Server) secureCookies() bool {
	if s.cfg == nil {
		return false
	}
	return s.cfg.SecureCookies
}

func clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     auth.CookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     CSRFCookieName,
		Value:    "",
		Path:     "/",
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
}
