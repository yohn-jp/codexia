package codexia.deployment.policy

import rego.v1

ready := {
    "M": "ready", "H": "ready", "D": "compatible",
    "A": "ready", "B": "compatible", "F": "compatible", "T": "none",
}

test_route_normal_update if {
    decision.route == "R8" with input as {
        "kind": "route", "state": ready, "intent": "update",
        "frontendAdmission": "allowed", "bootstrapResume": false, "restored": false,
    }
}
test_route_unknown_denied if {
    decision.route == "R0" with input as {
        "kind": "route",
        "state": object.union(ready, {"M": "unknown"}),
        "intent": "update", "frontendAdmission": "allowed",
        "bootstrapResume": false, "restored": false,
    }
}
test_route_initial_install if {
    decision.route == "R4" with input as {
        "kind": "route",
        "state": object.union(ready, {
            "H": "partial", "D": "absent", "A": "absent",
            "B": "absent", "F": "absent",
        }),
        "intent": "install", "frontendAdmission": "not-applicable",
        "bootstrapResume": false, "restored": false,
    }
}
test_route_invalid_observation_undefined if {
    not decision with input as {
        "kind": "route", "state": {"M": "ready"}, "intent": "update",
        "frontendAdmission": "allowed", "bootstrapResume": false, "restored": false,
    }
}
test_bootstrap_owner_pending if {
    decision.allow == true with input as {
        "kind": "bootstrap", "mode": "owner-setup", "initializeDatabase": false,
        "resumeAuthOnly": false,
        "plan": {"candidateRoute": "R5", "requiredApprovals": ["owner-enrollment"], "observation": {
            "state": object.union(ready, {"A": "pending", "B": "setup"}),
        }},
    }
}
test_bootstrap_owner_existing_refused if {
    decision.allow == false with input as {
        "kind": "bootstrap", "mode": "owner-setup", "initializeDatabase": false,
        "resumeAuthOnly": false,
        "plan": {"candidateRoute": "R5", "requiredApprovals": ["owner-enrollment"], "observation": {"state": ready}},
    }
}
test_image_compatibility_same_digest if {
    decision.allow == true with input as {
        "kind": "compatibility",
        "candidate": {"apiEpoch": 2, "profile": "full", "platform": "linux/amd64",
            "persistenceFormat": 2, "migrationFingerprint": "hash", "sourceSha": "sha"},
        "installed": {"apiEpoch": 2, "profile": "full", "platform": "linux/amd64",
            "persistenceFormat": 2, "migrationFingerprint": "hash", "sourceSha": "sha"},
        "candidateImage": "image", "installedImage": "image", "deployedUiEpoch": 2,
        "newerVersion": false,
    }
}
test_go_initial_db_absence if {
    decision.operation == "initializeDatabase" with input as {
        "kind": "initial-operation", "state": object.union(ready, {
            "D": "absent", "A": "absent", "B": "absent",
        }),
        "route": "R4", "blockers": ["approval-required"],
        "approvals": ["bootstrap", "database-initialization"],
        "publicProtocolEnabled": false, "databaseState": "absent",
        "bootstrapResume": false, "frontendState": "absent",
        "frontendPresent": false, "backendPresent": false,
    }
}
test_go_initial_not_exact_grant_refused if {
    decision.allow == false with input as {
        "kind": "initial-operation", "state": object.union(ready, {
            "D": "absent", "A": "absent", "B": "absent",
        }),
        "route": "R4", "blockers": ["approval-required"],
        "approvals": ["bootstrap"],
        "publicProtocolEnabled": false, "databaseState": "absent",
        "bootstrapResume": false, "frontendState": "absent",
        "frontendPresent": false, "backendPresent": false,
    }
}
