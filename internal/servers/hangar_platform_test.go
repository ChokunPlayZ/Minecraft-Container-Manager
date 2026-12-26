package servers

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/proxy"
)

func TestHangarCatalogPicksThePlatformAndVersionOfTheServer(t *testing.T) {
	const response = `{"pagination":{"count":1},"result":[{"name":"2.0","channel":{"name":"Release"},
		"downloads":{
			"PAPER":{"downloadUrl":"https://hangarcdn.papermc.io/paper.jar","fileInfo":{"name":"paper.jar"}},
			"VELOCITY":{"downloadUrl":"https://hangarcdn.papermc.io/velocity.jar","fileInfo":{"name":"velocity.jar"}},
			"WATERFALL":{"downloadUrl":"https://hangarcdn.papermc.io/waterfall.jar","fileInfo":{"name":"waterfall.jar"}}},
		"platformDependencies":{"PAPER":["1.21"],"VELOCITY":["3.4","4.0.0-SNAPSHOT"],"WATERFALL":["1.20","1.21.1"]}}]}`

	for _, tc := range []struct {
		name, serverType, version, want string
	}{
		{"paper exact", "paper", "1.21", "paper.jar"},
		{"paper has no prefix matching", "paper", "1.21.1", ""},
		{"velocity major.minor", "velocity", "3.4.0-SNAPSHOT", "velocity.jar"},
		{"velocity exact snapshot", "velocity", "4.0.0-SNAPSHOT", "velocity.jar"},
		{"velocity other release", "velocity", "3.3.0", ""},
		{"waterfall full version", "waterfall", "1.21.1", "waterfall.jar"},
		{"bungeecord non-numeric version", "bungeecord", "latest", "waterfall.jar"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			px := proxy.NewService()
			px.SetClient(&http.Client{Transport: roundTripFunc(func(*http.Request) *http.Response {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(response))}
			})})
			catalog, err := fetchModCatalog(context.Background(), px, Mod{Provider: "hangar", ProjectSlug: "example"},
				tc.serverType, tc.version, "", true, true)
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, build := range catalog.Builds {
				got = append(got, build.Filename)
			}
			var want []string
			if tc.want != "" {
				want = []string{tc.want}
			}
			if !slices.Equal(got, want) {
				t.Fatalf("builds = %v, want %v", got, want)
			}
		})
	}
}

func TestVelocityFiltersModrinthByItsLoader(t *testing.T) {
	if got := serverLoadersForType("velocity"); !slices.Equal(got, []string{"velocity"}) {
		t.Fatalf("serverLoadersForType(velocity) = %v", got)
	}
}
