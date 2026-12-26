package api

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/protocol/webauthncbor"
	"github.com/go-webauthn/webauthn/protocol/webauthncose"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/db"
)

// failSessionInserts makes every session creation fail until the returned
// function is called.
func failSessionInserts(t *testing.T, store *db.Store) (restore func()) {
	t.Helper()
	if _, err := store.DB.Exec(`CREATE TRIGGER fail_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END`); err != nil {
		t.Fatal(err)
	}
	return func() {
		if _, err := store.DB.Exec(`DROP TRIGGER fail_session`); err != nil {
			t.Fatal(err)
		}
	}
}

func assertSessionFailure(t *testing.T, response *httptest.ResponseRecorder) {
	t.Helper()
	var body apiError
	if response.Code != http.StatusInternalServerError {
		t.Fatalf("status %d: %s", response.Code, response.Body.String())
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Error.Code != "internal" || !strings.Contains(body.Error.Message, "session") {
		t.Fatalf("error body = %s", response.Body.String())
	}
	if cookies := response.Result().Cookies(); len(cookies) != 0 {
		t.Fatalf("cookies set without a session: %v", cookies)
	}
}

func postJSON(handler http.HandlerFunc, body string) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	handler(response, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body)))
	return response
}

func TestOnboardingSessionFailureLeavesAccountUsable(t *testing.T) {
	s, store := newSessionTestServer(t)
	credentials := `{"email":"admin@example.test","password":"correct-horse"}`

	restore := failSessionInserts(t, store)
	assertSessionFailure(t, postJSON(s.handleOnboarding, credentials))
	assertSessionFailure(t, postJSON(s.handleLogin, credentials))

	restore()
	response := postJSON(s.handleLogin, credentials)
	if response.Code != http.StatusOK || len(response.Result().Cookies()) == 0 {
		t.Fatalf("login after failed onboarding: %d %s", response.Code, response.Body.String())
	}
}

func newSessionTestServer(t *testing.T) (*Server, *db.Store) {
	t.Helper()
	s, store := newPasskeyStoreServer(t)
	s.sessions = auth.NewManager(store.DB)
	s.loginLimit = newLoginLimiter(10, time.Minute, time.Minute)
	return s, store
}

func TestPasskeyLoginSessionFailure(t *testing.T) {
	s, store := newSessionTestServer(t)
	ctx := context.Background()
	user, err := s.users.Create(ctx, "key@example.test", "hash")
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	point, err := key.PublicKey.Bytes() // 0x04 || X || Y
	if err != nil {
		t.Fatal(err)
	}
	publicKey, err := webauthncbor.Marshal(webauthncose.EC2PublicKeyData{
		PublicKeyData: webauthncose.PublicKeyData{KeyType: int64(webauthncose.EllipticKey), Algorithm: int64(webauthncose.AlgES256)},
		Curve:         int64(webauthncose.P256),
		XCoord:        point[1:33],
		YCoord:        point[33:],
	})
	if err != nil {
		t.Fatal(err)
	}
	credentialID := []byte("credential")
	if err := s.passkeys.Add(ctx, user.ID, "Laptop", &webauthn.Credential{ID: credentialID, PublicKey: publicKey}); err != nil {
		t.Fatal(err)
	}

	var begin struct {
		LoginID string `json:"login_id"`
		Options struct {
			PublicKey struct {
				Challenge string `json:"challenge"`
			} `json:"publicKey"`
		} `json:"options"`
	}
	servePasskey(t, s.handlePasskeyLoginBegin, "", &begin)

	encode := base64.RawURLEncoding.EncodeToString
	clientData, err := json.Marshal(map[string]string{"type": "webauthn.get", "challenge": begin.Options.PublicKey.Challenge, "origin": "https://localhost"})
	if err != nil {
		t.Fatal(err)
	}
	rpHash := sha256.Sum256([]byte("localhost"))
	authData := append(rpHash[:], 0x05, 0, 0, 0, 1) // user present and verified, counter 1
	clientHash := sha256.Sum256(clientData)
	digest := sha256.Sum256(append(append([]byte{}, authData...), clientHash[:]...))
	signature, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	assertion, err := json.Marshal(map[string]any{
		"login_id": begin.LoginID,
		"id":       encode(credentialID),
		"rawId":    encode(credentialID),
		"type":     "public-key",
		"response": map[string]string{
			"clientDataJSON":    encode(clientData),
			"authenticatorData": encode(authData),
			"signature":         encode(signature),
			"userHandle":        encode([]byte(user.ID)),
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	failSessionInserts(t, store)
	assertSessionFailure(t, postJSON(s.handlePasskeyLoginFinish, string(assertion)))
}
