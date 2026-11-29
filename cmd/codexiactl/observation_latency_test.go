package main

import (
	"context"
	"net/http"
	"path"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The handler holds each workflow read until all independent reads arrive.
// This proves overlap without relying on scheduler-dependent elapsed times.
func TestGitHubObservationOverlapsIndependentWorkflowReads(t *testing.T) {
	for _, history := range []bool{false, true} {
		t.Run(map[bool]string{false: "definitions", true: "history"}[history], func(t *testing.T) {
			var arrived atomic.Int64
			allArrived := make(chan struct{})
			g := newTestGitHub(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					t.Error("observation attempted a mutation")
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				switch {
				case strings.Contains(r.URL.Path, "/actions/workflows/"):
					if arrived.Add(1) == int64(len(githubWorkflows)) {
						close(allArrived)
					}
					select {
					case <-allArrived:
					case <-r.Context().Done():
						return
					}
					if history {
						githubTestJSON(t, w, map[string]any{"total_count": 0, "workflow_runs": []any{}})
					} else {
						githubTestJSON(t, w, map[string]any{"id": 1, "state": "active", "path": githubWorkflowPath(path.Base(r.URL.Path))})
					}
				case strings.HasSuffix(r.URL.Path, "/branches/main"):
					githubTestJSON(t, w, map[string]any{"name": "main", "protected": true, "commit": map[string]any{"sha": githubTestSHA}})
				case strings.HasSuffix(r.URL.Path, "/"+deploymentRepositoryName):
					githubTestJSON(t, w, githubTestRepository(githubTestTarget, map[string]any{"push": true}))
				case strings.HasSuffix(r.URL.Path, "/deployment-branch-policies"):
					githubTestJSON(t, w, map[string]any{"total_count": 1, "branch_policies": []any{map[string]any{"name": "main", "type": "branch"}}})
				case strings.HasSuffix(r.URL.Path, "/variables"):
					githubTestJSON(t, w, map[string]any{"total_count": 0, "variables": []any{}})
				case strings.HasSuffix(r.URL.Path, "/secrets"):
					githubTestJSON(t, w, map[string]any{"total_count": 0, "secrets": []any{}})
				case strings.HasSuffix(r.URL.Path, "/"+githubBootstrapEnvironment), strings.HasSuffix(r.URL.Path, "/"+githubProductionEnvironment):
					githubTestJSON(t, w, map[string]any{
						"id": 1, "name": path.Base(r.URL.Path),
						"deployment_branch_policy": map[string]any{"protected_branches": false, "custom_branch_policies": true},
					})
				default:
					t.Errorf("unexpected observation request %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			})
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			started := time.Now()
			if history {
				if _, err := g.Recent(ctx); err != nil {
					t.Fatal(err)
				}
			} else {
				snapshot, err := g.Observe(ctx)
				if err != nil || snapshot.MainSHA != githubTestSHA || !snapshot.Bootstrap.Protected || !snapshot.Production.Protected {
					t.Fatalf("observation lost protected target evidence: %v", err)
				}
			}
			t.Logf("CODEXIACTL_LATENCY github_history=%t requests_overlapped=%d elapsed_ms=%d", history, arrived.Load(), time.Since(started).Milliseconds())
		})
	}
}

func TestCloudflareZoneObservationReusesOnlySharedSuffixes(t *testing.T) {
	const account = "12121212121212121212121212121212"
	const zone = "34343434343434343434343434343434"
	var calls []string
	runner := cfFixtureRunner(func(_ context.Context, args ...string) ([]byte, error) {
		suffix := args[3]
		calls = append(calls, suffix)
		if suffix == "example.test" {
			return []byte(`[{"ID":"` + zone + `","Name":"example.test","Status":"active","Account":{"ID":"` + account + `"}}]`), nil
		}
		return []byte("[]"), nil
	})
	for observation := 0; observation < 2; observation++ {
		inventory := make(map[string][]cfZone)
		for _, host := range []string{"app.example.test", "ssh.example.test"} {
			got, err := cfFindZoneInObservation(t.Context(), runner, host, inventory)
			if err != nil || got.ID != zone || got.Account.ID != account {
				t.Fatalf("zone verification failed: %v", err)
			}
		}
	}
	want := "app.example.test,example.test,ssh.example.test,app.example.test,example.test,ssh.example.test"
	if strings.Join(calls, ",") != want {
		t.Fatalf("expected shared suffix read once per observation, got %v", calls)
	}
	t.Logf("CODEXIACTL_LATENCY zone_commands_per_observation=%d", len(calls)/2)
}
