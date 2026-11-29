package main

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRepositoryDeploymentConfigReadsOnlySelectedRepositoryScope(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		variables []map[string]string
		forbidden bool
		wantError bool
	}{
		{name: "configured", variables: []map[string]string{{"name": publicOriginVariable, "value": "https://codexia.example.test"}, {"name": managementHostnameVariable, "value": "ssh.example.test"}}},
		{name: "missing"},
		{name: "empty", variables: []map[string]string{{"name": publicOriginVariable, "value": ""}}},
		{name: "forbidden", forbidden: true, wantError: true},
		{name: "duplicate", variables: []map[string]string{{"name": publicOriginVariable, "value": "https://codexia.example.test"}, {"name": publicOriginVariable, "value": "https://other.example.test"}}, wantError: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newTestGitHubFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					t.Errorf("unexpected write: %s", r.Method)
					http.Error(w, "unexpected write", http.StatusMethodNotAllowed)
					return
				}
				switch r.URL.Path {
				case "/repos/yohn-jp/codexia":
					githubTestJSON(t, w, githubTestRepository(githubTestTarget, map[string]any{"push": true}))
				case "/repos/yohn-jp/codexia/actions/variables":
					if tc.forbidden {
						w.WriteHeader(http.StatusForbidden)
						return
					}
					githubTestJSON(t, w, map[string]any{"total_count": len(tc.variables), "variables": tc.variables})
				default:
					t.Errorf("unexpected scope: %s", r.URL.Path)
					http.NotFound(w, r)
				}
			})
			result, err := g.readRepositoryDeploymentConfig(t.Context())
			if tc.wantError {
				require.Error(t, err)
				require.Nil(t, result.PublicOrigin)
				require.Nil(t, result.ManagementHostname)
				return
			}
			require.NoError(t, err)
			switch tc.name {
			case "configured":
				require.NotNil(t, result.PublicOrigin)
				require.NotNil(t, result.ManagementHostname)
				identity, err := result.identity(githubTestTarget)
				require.NoError(t, err)
				require.Len(t, identity, 64)
			case "missing":
				require.Nil(t, result.PublicOrigin)
				require.Nil(t, result.ManagementHostname)
			case "empty":
				require.NotNil(t, result.PublicOrigin)
				require.Empty(t, *result.PublicOrigin)
			}
		})
	}
}

func TestRepositoryDeploymentConfigIdentityBindsBothHostnamesAndRepository(t *testing.T) {
	t.Parallel()
	origin, management := "https://codexia.example.test", "ssh.example.test"
	config := repositoryDeploymentConfig{PublicOrigin: &origin, ManagementHostname: &management}
	original, err := config.identity(githubTestTarget)
	require.NoError(t, err)
	other := githubTestTarget
	other.RepoID++
	changed, err := config.identity(other)
	require.NoError(t, err)
	require.NotEqual(t, original, changed)
	other = githubTestTarget
	other.OwnerID++
	changed, err = config.identity(other)
	require.NoError(t, err)
	require.NotEqual(t, original, changed)
	management = "other-ssh.example.test"
	changed, err = config.identity(githubTestTarget)
	require.NoError(t, err)
	require.NotEqual(t, original, changed)
	origin = "https://different.example.test"
	different, err := config.identity(githubTestTarget)
	require.NoError(t, err)
	require.NotEqual(t, changed, different)
	for _, invalid := range []string{"", "http://codexia.example.test", "https://codexia.example.test/", "https://127.0.0.1", "https://other-ssh.example.test"} {
		origin = invalid
		_, err := config.identity(githubTestTarget)
		require.Error(t, err)
	}
}
