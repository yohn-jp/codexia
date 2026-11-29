package main

import (
    "bytes"
    "encoding/json"
    "os"
    "os/exec"
    "strings"
    "testing"
)

// Experimental cross-language parity only. Ordinary CLI behavior and its
// independent trust boundary remain unchanged until the architecture gate
// explicitly adopts a Rego-based implementation.
func TestInitialOperationRegoParity(t *testing.T) {
    if os.Getenv("CODEXIA_OPA_POLICY_EXPERIMENT") != "1" {
        t.Skip("Rego adoption experiment is confined to the pinned OPA CI lane")
    }
    opa, err := exec.LookPath("opa")
    if err != nil { t.Fatal("Pinned OPA executable is mandatory for the experiment:", err) }
    base := func() lifecycleReceipt {
        r := lifecycleReceipt{}
        r.Plan.Observation.State = lifecycleState{M: "ready", H: "ready", D: "absent", A: "absent", B: "absent", F: "absent", T: "none"}
        r.Plan.CandidateRoute = "R4"
        r.Plan.Blockers = []string{"approval-required"}
        r.Plan.RequiredApprovals = []string{"bootstrap", "database-initialization"}
        r.Evidence.Host.Database.State = "absent"
        return r
    }
    cases := []struct{
        name string
        change func(*lifecycleReceipt)
    }{
        {"fresh-db", func(*lifecycleReceipt){}},
        {"pristine-db-refused", func(r *lifecycleReceipt){r.Plan.Observation.State.D = "pristine"}},
        {"no-positive-db-absence", func(r *lifecycleReceipt){r.Evidence.Host.Database.State = "unknown"}},
        {"missing-init-grant", func(r *lifecycleReceipt){r.Plan.RequiredApprovals = []string{"bootstrap"}}},
        {"wrong-route", func(r *lifecycleReceipt){r.Plan.CandidateRoute = "R8"}},
        {"unprepared-management", func(r *lifecycleReceipt){r.Plan.Observation.State.M = "unprepared"}},
        {"pending-transaction", func(r *lifecycleReceipt){r.Plan.Observation.State.T = "resume"}},
        {"public-protocol", func(r *lifecycleReceipt){r.Evidence.Edge.PublicProtocolEnabled = true}},
        {"extra-blocker", func(r *lifecycleReceipt){r.Plan.Blockers = []string{"approval-required", "state-or-intent-not-admitted"}}},
        {"existing-owner", func(r *lifecycleReceipt){r.Plan.Observation.State.A = "ready"}},
        {"verified-auth-resume", func(r *lifecycleReceipt){
            r.Plan.Observation.State.D = "compatible"
            r.Plan.Observation.BootstrapResume = json.RawMessage(`{"checkpoint":"empty-auth-schema"}`)
        }},
        {"no-auth-resume", func(r *lifecycleReceipt){r.Plan.Observation.State.D = "compatible"}},
        {"r5-owner-pending", func(r *lifecycleReceipt){
            r.Plan.Observation.State.D = "compatible"
            r.Plan.Observation.State.A = "pending"
            r.Plan.Observation.State.F = "compatible"
            r.Plan.CandidateRoute = "R5"
            r.Plan.RequiredApprovals = []string{"owner-enrollment"}
        }},
        {"r5-frontend-incompatible-refused", func(r *lifecycleReceipt){
            r.Plan.Observation.State.D = "compatible"
            r.Plan.Observation.State.A = "pending"
            r.Plan.Observation.State.F = "incompatible"
            r.Plan.CandidateRoute = "R5"
            r.Plan.RequiredApprovals = []string{"owner-enrollment"}
        }},
        {"r5-frontend-incompatible-verified", func(r *lifecycleReceipt){
            r.Plan.Observation.State.D = "compatible"
            r.Plan.Observation.State.A = "pending"
            r.Plan.Observation.State.F = "incompatible"
            r.Plan.CandidateRoute = "R5"
            r.Plan.RequiredApprovals = []string{"owner-enrollment"}
            r.Evidence.Edge.FrontendState = "running"
            r.Evidence.Edge.Frontend = &frontendIdentity{SourceSHA: strings.Repeat("b",40)}
        }},
    }
    for _, tc := range cases {
        t.Run(tc.name, func(t *testing.T){
            r:=base()
            tc.change(&r)
            input := map[string]any{
                "kind": "initial-operation",
                "state": r.Plan.Observation.State,
                "route": r.Plan.CandidateRoute,
                "blockers": r.Plan.Blockers,
                "approvals": r.Plan.RequiredApprovals,
                "publicProtocolEnabled": r.Evidence.Edge.PublicProtocolEnabled,
                "databaseState": r.Evidence.Host.Database.State,
                "bootstrapResume": len(r.Plan.Observation.BootstrapResume)>0 && string(r.Plan.Observation.BootstrapResume)!="null",
                "frontendState": r.Evidence.Edge.FrontendState,
                "frontendPresent": r.Evidence.Edge.Frontend!=nil,
                "backendPresent": r.Evidence.Edge.Backend!=nil,
            }
            payload,err:=json.Marshal(input)
            if err!=nil {t.Fatal(err)}
            command:=exec.Command(opa,"eval","--strict-builtin-errors","--format=json","--data",
                "../../scripts/deployment/policy/decisions.rego","--stdin-input","data.codexia.deployment.policy.decision")
            command.Stdin=bytes.NewReader(payload)
            output,err:=command.Output()
            if err!=nil {t.Fatalf("OPA evaluation failed: %v",err)}
            var reply struct {
                Result []struct {
                    Expressions []struct {
                        Value struct {
                            Allow bool `json:"allow"`
                            Operation string `json:"operation"`
                        } `json:"value"`
                    } `json:"expressions"`
                } `json:"result"`
            }
            if err:=json.Unmarshal(output,&reply);err!=nil {t.Fatal(err)}
            if len(reply.Result)!=1 || len(reply.Result[0].Expressions)!=1 {
                t.Fatal("OPA returned undefined admission decision")
            }
            decision:=reply.Result[0].Expressions[0].Value
            operation,err:=r.initialOperation()
            accepted:=err==nil
            expected:="denied"
            if accepted {
                switch operation {
                case initializeDatabase: expected="initializeDatabase"
                case resumeAuthOnly: expected="resumeAuthOnly"
                case publishFrontend: expected="publishFrontend"
                default: t.Fatalf("Unrecognized Go operation: %v",operation)
                }
            }
            if decision.Allow!=accepted || decision.Operation!=expected {
                t.Fatalf("Go operation=%s allow=%t, Rego operation=%s allow=%t",expected,accepted,decision.Operation,decision.Allow)
            }
        })
    }
}
