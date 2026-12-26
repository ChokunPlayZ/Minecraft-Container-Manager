package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/db"
)

func newPasskeyStoreServer(t *testing.T) (*Server, *db.Store) {
	t.Helper()
	store, err := db.Open(filepath.Join(t.TempDir(), "mcm.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	webAuthn, err := webauthn.New(&webauthn.Config{
		RPID:          "localhost",
		RPDisplayName: "MCM",
		RPOrigins:     []string{"https://localhost"},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{
		users:      auth.NewUsers(store.DB),
		passkeys:   auth.NewPasskeys(store.DB),
		webAuthn:   webAuthn,
		ceremonies: newCeremonyStore(),
	}
	return s, store
}

func newPasskeyTestServer(t *testing.T) (*Server, auth.User) {
	t.Helper()
	s, _ := newPasskeyStoreServer(t)
	user, err := s.users.Create(context.Background(), "key@example.test", "hash")
	if err != nil {
		t.Fatal(err)
	}
	return s, user
}

func servePasskey(t *testing.T, handler http.HandlerFunc, userID string, out any) {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, "/", nil)
	request = request.WithContext(context.WithValue(request.Context(), ctxUserID, userID))
	response := httptest.NewRecorder()
	handler(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status %d: %s", response.Code, response.Body.String())
	}
	if err := json.Unmarshal(response.Body.Bytes(), out); err != nil {
		t.Fatal(err)
	}
}

func TestPasskeyListReturnsStoredNames(t *testing.T) {
	s, user := newPasskeyTestServer(t)
	for _, name := range []string{"Laptop", "Security key"} {
		if err := s.passkeys.Add(context.Background(), user.ID, name, &webauthn.Credential{ID: []byte(name)}); err != nil {
			t.Fatal(err)
		}
	}
	var list []struct{ ID, Name string }
	servePasskey(t, s.handlePasskeyList, user.ID, &list)
	names := map[string]string{}
	for _, item := range list {
		names[item.ID] = item.Name
	}
	for _, name := range []string{"Laptop", "Security key"} {
		if got := names[auth.CredentialIDString([]byte(name))]; got != name {
			t.Fatalf("name for %q = %q in %+v", name, got, list)
		}
	}
}

func TestPasskeyRegistrationRequiresDiscoverableVerifiedCredential(t *testing.T) {
	s, user := newPasskeyTestServer(t)
	var begin struct {
		RegistrationID string                      `json:"registration_id"`
		Options        protocol.CredentialCreation `json:"options"`
	}
	servePasskey(t, s.handlePasskeyRegisterBegin, user.ID, &begin)
	selection := begin.Options.Response.AuthenticatorSelection
	if selection.ResidentKey != protocol.ResidentKeyRequirementRequired ||
		selection.RequireResidentKey == nil || !*selection.RequireResidentKey ||
		selection.UserVerification != protocol.VerificationRequired {
		t.Fatalf("authenticator selection = %+v", selection)
	}
}

func TestPasskeyLoginRequiresUserVerification(t *testing.T) {
	s, _ := newPasskeyTestServer(t)
	var begin struct {
		LoginID string                       `json:"login_id"`
		Options protocol.CredentialAssertion `json:"options"`
	}
	servePasskey(t, s.handlePasskeyLoginBegin, "", &begin)
	if begin.Options.Mediation != "" || begin.Options.Response.UserVerification != protocol.VerificationRequired {
		t.Fatalf("options = %+v", begin.Options)
	}
	session, ok := s.ceremonies.take(begin.LoginID)
	if !ok || session.UserVerification != protocol.VerificationRequired {
		t.Fatalf("session does not enforce user verification: %+v", session)
	}
}
