package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRepositoryVariablesCreateOnlyPlanning(t *testing.T) {
	t.Parallel()
	origin, management := "https://codexia.example.test", "ssh.example.test"
	different := "https://different.example.test"
	desired := repositoryDeploymentConfig{PublicOrigin: &origin, ManagementHostname: &management}
	for _, tc := range []struct {
		name     string
		current  repositoryDeploymentConfig
		want     int
		conflict bool
	}{
		{name: "both missing", want: 2},
		{name: "one missing", current: repositoryDeploymentConfig{PublicOrigin: &origin}, want: 1},
		{name: "same values", current: desired},
		{name: "do not overwrite", current: repositoryDeploymentConfig{PublicOrigin: &different}, conflict: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plan, err := planMissingRepositoryVariables(tc.current, desired)
			if tc.conflict {
				require.Error(t, err)
				require.Empty(t, plan)
				return
			}
			require.NoError(t, err)
			require.Len(t, plan, tc.want)
			for _, write := range plan {
				require.Contains(t, []string{publicOriginVariable, managementHostnameVariable}, write.name)
				require.NotEmpty(t, write.value)
			}
		})
	}
}

func TestRepositoryVariablesDistinctMissingAndEmptyAndInvalid(t *testing.T) {
	t.Parallel()
	origin, management := "https://codexia.example.test", "ssh.example.test"
	desired := repositoryDeploymentConfig{PublicOrigin: &origin, ManagementHostname: &management}
	empty := ""
	plan, err := planMissingRepositoryVariables(repositoryDeploymentConfig{PublicOrigin: &empty}, desired)
	require.Error(t, err)
	require.Empty(t, plan)
	require.False(t, sameRepositoryDeploymentConfig(
		repositoryDeploymentConfig{PublicOrigin: nil}, repositoryDeploymentConfig{PublicOrigin: &empty}))
	require.True(t, sameRepositoryDeploymentConfig(desired, desired))
	invalid := "http://codexia.example.test"
	_, err = planMissingRepositoryVariables(repositoryDeploymentConfig{}, repositoryDeploymentConfig{
		PublicOrigin: &invalid, ManagementHostname: &management,
	})
	require.Error(t, err)
}

func TestRepositoryVariableRegistrationRejectsInvalidPlanBeforeProviderIO(t *testing.T) {
	t.Parallel()
	control := new(githubControl)
	err := control.registerMissingRepositoryDeploymentConfig(
		t.Context(), new(githubTestOperator), repositoryDeploymentConfig{}, repositoryDeploymentConfig{})
	require.Error(t, err)
}

func TestRepositoryVariablesRequireExplicitAppWriteDelegation(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, grant string
		accepted    bool
	}{
		{name: "write", grant: "write", accepted: true},
		{name: "read", grant: "read"},
		{name: "not granted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newTestGitHubFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != "/user/installations" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
					http.NotFound(w, r)
					return
				}
				permissions := map[string]string{"contents": "read", "metadata": "read"}
				if tc.grant != "" {
					permissions["actions_variables"] = tc.grant
				}
				githubTestJSON(t, w, map[string]any{"total_count": 1, "installations": []any{
					map[string]any{
						"id": githubTestTarget.InstallationID, "client_id": githubTestAppID,
						"permissions": permissions,
					},
				}})
			})
			err := g.requireRepositoryVariableWriteDelegation(t.Context())
			if tc.accepted {
				require.NoError(t, err)
			} else {
				require.ErrorContains(t, err, "Actions Variables permission")
			}
		})
	}
}

func TestRepositoryVariableRegistrationHTTPOutcomes(t *testing.T) {
	t.Parallel()
	origin := "https://codexia.example.test"
	management := "ssh.example.test"
	desired := repositoryDeploymentConfig{PublicOrigin: &origin, ManagementHostname: &management}
	for _, tc := range []struct {
		name        string
		postStatus  int
		readbackBad bool
		failSecond  bool
		deny        bool
		wantWrites  int
		wantError   bool
	}{
		{name: "creates both missing variables", wantWrites: 2},
		{name: "refuses explicit approval denial", deny: true, wantError: true},
		{name: "conflicting concurrent creation", postStatus: http.StatusConflict, wantWrites: 1, wantError: true},
		{name: "permission revoked before create", postStatus: http.StatusForbidden, wantWrites: 1, wantError: true},
		{name: "ambiguous upstream response", postStatus: http.StatusServiceUnavailable, wantWrites: 1, wantError: true},
		{name: "created but readback absent", readbackBad: true, wantWrites: 1, wantError: true},
		{name: "second write fails after first verified", failSecond: true, wantWrites: 2, wantError: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var writes int
			vars := map[string]string{}
			g := newTestGitHubFixture(t, func(w http.ResponseWriter, r *http.Request) {
				const root = "/repos/fixture-org/codexia/actions/variables"
				switch {
				case r.URL.Path == "/user/installations":
					githubTestJSON(t, w, map[string]any{
						"total_count": 1, "installations": []any{map[string]any{
							"id":                   githubTestTarget.InstallationID,
							"client_id":            githubTestAppID,
							"repository_selection": "selected",
							"account":              map[string]any{"id": githubTestTarget.OwnerID, "login": githubTestTarget.Owner},
							"permissions": map[string]string{
								"metadata": "read", "contents": "read", "actions": "write",
								"environments": "write", "administration": "read",
								"actions_variables": "write",
							},
						}},
					})
				case r.URL.Path == "/user/installations/317/repositories":
					githubTestJSON(t, w, map[string]any{"total_count": 1, "repositories": []any{
						githubTestRepository(githubTestTarget, map[string]any{"push": true}),
					}})
				case r.URL.Path == "/repos/fixture-org/codexia/actions/oidc/customization/sub":
					githubTestJSON(t, w, map[string]any{
						"use_default": true, "use_immutable_subject": true,
						"sub_claim_prefix": githubTestTarget.oidcPrefix(),
					})
				case r.URL.Path == githubTestLockPath+"/"+githubSettingsWriterVariable:
					githubTestJSON(t, w, map[string]string{
						"name": githubSettingsWriterVariable, "value": githubTestOperationA,
					})
				case r.URL.Path == root && r.Method == http.MethodGet:
					items := make([]any, 0, len(vars))
					for name, value := range vars {
						items = append(items, map[string]string{"name": name, "value": value})
					}
					githubTestJSON(t, w, map[string]any{"total_count": len(items), "variables": items})
				case r.URL.Path == root && r.Method == http.MethodPost:
					writes++
					var item struct{ Name, Value string }
					if err := json.NewDecoder(r.Body).Decode(&item); err != nil {
						t.Errorf("invalid JSON create request: %v", err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if item.Name != publicOriginVariable && item.Name != managementHostnameVariable {
						t.Errorf("attempted to create unexpected variable %q", item.Name)
					}
					if _, exists := vars[item.Name]; exists {
						t.Error("attempted to overwrite an existing Repository Variable")
					}
					if tc.postStatus != 0 || (tc.failSecond && writes == 2) {
						status := tc.postStatus
						if status == 0 {
							status = http.StatusServiceUnavailable
						}
						w.WriteHeader(status)
						return
					}
					if !tc.readbackBad {
						vars[item.Name] = item.Value
					}
					w.WriteHeader(http.StatusCreated)
				case strings.HasPrefix(r.URL.Path, root+"/") && r.Method == http.MethodGet:
					name := strings.TrimPrefix(r.URL.Path, root+"/")
					if value, exists := vars[name]; exists {
						githubTestJSON(t, w, map[string]string{"name": name, "value": value})
						return
					}
					w.WriteHeader(http.StatusNotFound)
				case githubTestProtection(t, w, r):
					return
				default:
					t.Errorf("unexpected HTTP request %s %s", r.Method, r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			})
			g.settingsWriter = &githubSecretWriteWindow{control: g, operationID: githubTestOperationA}
			err := g.registerMissingRepositoryDeploymentConfig(
				t.Context(), &githubTestOperator{deny: tc.deny}, repositoryDeploymentConfig{}, desired)
			if tc.wantError {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
				require.Equal(t, origin, vars[publicOriginVariable])
				require.Equal(t, management, vars[managementHostnameVariable])
			}
			if tc.failSecond {
				require.Equal(t, origin, vars[publicOriginVariable])
				require.NotContains(t, vars, managementHostnameVariable)
			}
			require.Equal(t, tc.wantWrites, writes, "write count must stop at the first failure")
			require.LessOrEqual(t, writes, 2)
		})
	}
}
