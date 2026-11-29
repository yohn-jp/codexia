package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
)

func TestConfigurationFrontendCandidateCannotPublishOrChangeItsSource(t *testing.T) {
	t.Parallel()
	const runID int64 = 101
	for _, tc := range []struct {
		name       string
		privileged string
		source     string
		artifact   bool
		allowed    bool
	}{
		{"candidate-only", "skipped", githubTestSHA, true, true},
		{"privileged-published", "success", githubTestSHA, true, false},
		{"foreign-source", "skipped", strings.Repeat("b", 40), true, false},
		{"missing-artifact", "skipped", githubTestSHA, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newTestGitHubFixture(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/repos/fixture-org/codexia/actions/runs/101/attempts/1/jobs":
					githubTestJSON(t, w, map[string]any{
						"total_count": 3,
						"jobs": []map[string]any{
							{
								"name": "Authorize exact-source frontend release", "run_id": 101, "run_attempt": 1,
								"head_sha": tc.source, "status": "completed", "conclusion": "success",
							},
							{
								"name": "Build and verify UI assets", "run_id": 101, "run_attempt": 1,
								"head_sha": tc.source, "status": "completed", "conclusion": "success",
							},
							{
								"name": "Verify production Access and identity paths", "run_id": 101, "run_attempt": 1,
								"head_sha": tc.source, "status": "completed", "conclusion": tc.privileged,
							},
						},
					})
				case "/repos/fixture-org/codexia/actions/runs/101/artifacts":
					var artifacts []map[string]any
					if tc.artifact {
						artifacts = []map[string]any{{
							"id": 2, "name": "codexia-frontend-" + githubTestSHA + "-attempt-1",
							"digest": "sha256:" + strings.Repeat("a", 64), "expired": false,
						}}
					}
					githubTestJSON(t, w, map[string]any{"total_count": len(artifacts), "artifacts": artifacts})
				default:
					t.Errorf("unrecognized REST observation: %s", r.URL.Path)
					http.NotFound(w, r)
				}
			})
			ok, err := g.verifiedFrontendCandidateJob(context.Background(), githubTestSHA, runID, 1)
			if tc.allowed && (!ok || err != nil) {
				t.Fatalf("valid candidate not observed: %v", err)
			}
			if !tc.allowed && (ok || err == nil) {
				t.Fatalf("unsafe candidate accepted: %v", err)
			}
		})
	}
}
