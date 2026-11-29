package main

import (
	"net/http"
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
