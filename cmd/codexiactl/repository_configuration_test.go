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
				case "/repos/fixture-org/codexia":
					githubTestJSON(t, w, githubTestRepository(githubTestTarget, map[string]any{"push": true}))
				case "/repos/fixture-org/codexia/actions/variables":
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

// Shared with scripts/deployment/bootstrap/public-env.test.mjs. The digest
// is the independently specified canonical JSON wire format, not a test
// copied from either implementation's return value.
func TestRepositoryDeploymentIdentityMatchesProtectedWorkflow(t *testing.T) {
	t.Parallel()
	origin, management := "https://codexia.example.test", "codexia-ssh.example.test"
	config := repositoryDeploymentConfig{PublicOrigin: &origin, ManagementHostname: &management}
	target := githubTarget{Owner: "fixture-org", OwnerID: 101, RepoID: 202, InstallationID: 317}
	digest, err := config.identity(target)
	require.NoError(t, err)
	require.Equal(t, "4f9c92d7fde91eae1b7d20a2386e96607bc4969460a9585f8fbae39ccd8db80c", digest)
}

func TestRepositoryDeploymentConfigPaginationIsCompleteAndFailClosed(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                             string
		omitNext, duplicate, changeTotal bool
		wantError                        bool
	}{
		{name: "all pages"},
		{name: "missing next page", omitNext: true, wantError: true},
		{name: "duplicate across pages", duplicate: true, wantError: true},
		{name: "changed total count", changeTotal: true, wantError: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newTestGitHubFixture(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/repos/fixture-org/codexia":
					githubTestJSON(t, w, githubTestRepository(githubTestTarget, map[string]any{"push": true}))
				case "/repos/fixture-org/codexia/actions/variables":
					if r.URL.Query().Get("page") == "2" {
						name := "UNRELATED_VARIABLE"
						if tc.duplicate {
							name = publicOriginVariable
						}
						count := 3
						if tc.changeTotal {
							count = 4
						}
						githubTestJSON(t, w, map[string]any{"total_count": count, "variables": []any{
							map[string]string{"name": name, "value": "other"},
						}})
						return
					}
					if !tc.omitNext {
						w.Header().Set("Link", "<http://"+r.Host+r.URL.Path+"?page=2>; rel=\"next\"")
					}
					githubTestJSON(t, w, map[string]any{"total_count": 3, "variables": []any{
						map[string]string{"name": publicOriginVariable, "value": "https://codexia.example.test"},
						map[string]string{"name": managementHostnameVariable, "value": "ssh.example.test"},
					}})
				default:
					t.Errorf("unexpected request path: %s", r.URL.Path)
					http.NotFound(w, r)
				}
			})
			config, err := g.readRepositoryDeploymentConfig(t.Context())
			if tc.wantError {
				require.Error(t, err)
				require.Nil(t, config.PublicOrigin)
				require.Nil(t, config.ManagementHostname)
				return
			}
			require.NoError(t, err)
			require.NotNil(t, config.PublicOrigin)
			require.NotNil(t, config.ManagementHostname)
		})
	}
}

func TestProtectedEnvironmentMustNotShadowRepositoryConfig(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		b, p map[string]string
		want bool
	}{
		{"no-shadow", map[string]string{"UNRELATED": "value"}, nil, false},
		{"bootstrap-origin", map[string]string{"CODEXIA_PUBLIC_ORIGIN": "https://shadow.example"}, nil, true},
		{"bootstrap-ssh", map[string]string{"codexia_management_hostname": "shadow.example"}, nil, true},
		{"production-origin", nil, map[string]string{"CODEXIA_PUBLIC_ORIGIN": "https://shadow.example"}, true},
		{"production-ssh", nil, map[string]string{"CoDeXiA_MaNaGeMeNt_HoStNaMe": "shadow.example"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snapshot := githubSnapshot{
				Bootstrap:  githubEnvironment{Variables: tc.b},
				Production: githubEnvironment{Variables: tc.p},
			}
			err := rejectEnvironmentDeploymentConfigOverrides(snapshot)
			if tc.want {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
			}
		})
	}
}
