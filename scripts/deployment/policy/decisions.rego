package codexia.deployment.policy

import rego.v1

# Non-production adoption comparison. The normative authority remains StrictDoc.
# The policy uses native Rego rules, not a JSON checkpoint DSL. In the
# experiment the existing Go/Node admission guards are reference oracles.
state_values := {
    "M": {"unprepared", "ready", "unknown"},
    "H": {"absent", "partial", "ready", "drift", "unknown"},
    "D": {"absent", "pristine", "compatible", "incompatible", "lost", "unknown"},
    "A": {"absent", "pending", "unprepared", "ready", "legacy", "incompatible", "recovery", "unknown"},
    "B": {"absent", "setup", "compatible", "incompatible", "fault", "unknown"},
    "F": {"absent", "compatible", "incompatible", "fault", "unknown"},
    "T": {"none", "resume", "recover", "unknown"},
}

valid_route_request(req) if {
    is_object(req)
    is_object(req.state)
    count(object.keys(req.state)) == 7
    every key, choices in state_values {
        req.state[key] in choices
    }
    req.intent in {"install", "adopt", "update", "maintenance", "restore"}
    req.frontendAdmission in {"allowed", "denied", "not-applicable", "unknown"}
    is_boolean(req.bootstrapResume)
    is_boolean(req.restored)
}

# Rego else preserves the canonical R0-R8 priority ordering exactly.
classify_route(s, intent, frontend, bootstrap_resume, restored) := "R0" if {
    s.M != "ready"
} else := "R0" if {
    s.T == "unknown"
} else := "R1" if {
    s.T != "none"
} else := "R2" if {
    s.D == "lost"
    intent == "restore"
} else := "R0" if {
    s.D == "lost"
} else := "R0" if {
    some key in object.keys(s)
    s[key] == "unknown"
} else := "R3" if {
    intent == "restore"
    restored
    s.H == "ready"
    s.D == "compatible"
    s.A == "ready"
    s.B == "absent"
    s.F == "compatible"
} else := "R0" if {
    intent == "restore"
} else := "R4" if {
    intent == "install"
    s.D == "absent"
    s.A == "absent"
    s.H in {"ready", "partial"}
    s.B in {"absent", "fault"}
    s.F != "fault"
} else := "R0" if {
    s.H == "absent"
    s.D in {"compatible", "incompatible"}
} else := "R0" if {
    s.H == "absent"
    s.B != "absent"
} else := "R0" if {
    s.D in {"absent", "pristine"}
    s.A in {"ready", "legacy", "unprepared"}
} else := "R0" if {
    s.D in {"absent", "pristine"}
    s.B in {"setup", "compatible", "incompatible"}
} else := "R0" if {
    s.B in {"compatible", "incompatible"}
    s.A in {"absent", "pending", "unprepared"}
} else := "R0" if {
    s.D == "incompatible"
} else := "R0" if {
    s.A in {"legacy", "incompatible"}
} else := "R0" if {
    s.B == "incompatible"
} else := "R3" if {
    s.H == "drift"
} else := "R3" if {
    s.A == "recovery"
} else := "R3" if {
    s.B == "fault"
} else := "R3" if {
    s.F == "fault"
} else := "R4" if {
    bootstrap_resume
    intent == "install"
    s.H == "ready"
    s.D == "compatible"
    s.A == "absent"
    s.B == "absent"
} else := "R0" if {
    s.H in {"absent", "partial"}
    intent != "install"
    intent != "adopt"
} else := "R0" if {
    s.D in {"absent", "pristine"}
    intent != "install"
    intent != "adopt"
} else := "R0" if {
    s.A == "absent"
    intent != "install"
    intent != "adopt"
} else := "R0" if {
    intent == "adopt"
    s.D in {"absent", "pristine"}
    s.H in {"absent", "partial"}
} else := "R0" if {
    intent == "adopt"
    s.D in {"absent", "pristine"}
} else := "R0" if {
    s.A == "absent"
    intent == "adopt"
    s.H in {"absent", "partial"}
} else := "R0" if {
    s.A == "absent"
    intent == "adopt"
} else := "R0" if {
    s.A == "absent"
    s.D == "compatible"
    s.H in {"absent", "partial"}
} else := "R0" if {
    s.A == "absent"
    s.D == "compatible"
} else := "R4" if {
    s.H in {"absent", "partial"}
} else := "R4" if {
    s.D in {"absent", "pristine"}
} else := "R4" if {
    s.A == "absent"
} else := "R5" if {
    s.A in {"pending", "unprepared"}
    intent == "install"
    s.B in {"absent", "setup"}
} else := "R0" if {
    s.A in {"pending", "unprepared"}
} else := "R0" if {
    s.B == "setup"
} else := "R0" if {
    s.A != "ready"
} else := "R0" if {
    s.H != "ready"
} else := "R0" if {
    s.D != "compatible"
} else := "R6" if {
    s.B == "absent"
    intent in {"install", "adopt"}
    s.F == "compatible"
} else := "R0" if {
    s.B == "absent"
} else := "R0" if {
    s.F == "absent"
} else := "R8" if {
    frontend == "allowed"
} else := "R0"

route_result(req) := classify_route(req.state, req.intent, req.frontendAdmission, req.bootstrapResume, req.restored) if {
    valid_route_request(req)
}

decision := {"kind": "route", "route": route_result(input), "valid": true} if {
    input.kind == "route"
    valid_route_request(input)
}

# Batched evaluation avoids attributing one OPA process startup to each state in
# the complete route-product test. Unknown input causes the entire batch to fail.
decision := {"kind": "route-batch", "routes": routes, "valid": true} if {
    input.kind == "route-batch"
    is_array(input.examples)
    count(input.examples) > 0
    every req in input.examples {
        valid_route_request(req)
    }
    routes := [route_result(req) | some req in input.examples]
}

bootstrap_routes := {
    "bootstrap": "R4",
    "publish-frontend": "R5",
    "owner-setup": "R5",
    "prepare-activation": "R5",
}

# Grants are derived from requested operation independently of the allow rule
# to avoid circular authorization. A signed plan must still be verified by
# the caller before any operation is dispatched.
requires_db_grant if {
    input.initializeDatabase == true
}
requires_db_grant if {
    input.resumeAuthOnly == true
}

bootstrap_grants := ["bootstrap", "database-initialization"] if {
    input.mode == "bootstrap"
    requires_db_grant
} else := ["bootstrap"] if {
    input.mode == "bootstrap"
} else := ["owner-enrollment"] if {
    input.mode in {"publish-frontend", "owner-setup", "prepare-activation"}
} else := []

bootstrap_resume_valid if {
    input.resumeAuthOnly == false
}
bootstrap_resume_valid if {
    input.resumeAuthOnly == true
    input.initializeDatabase == false
    is_object(input.plan.observation.bootstrapResume)
}

owner_state_valid if {
    input.mode == "prepare-activation"
    input.plan.observation.state.A == "unprepared"
}
owner_state_valid if {
    input.mode in {"publish-frontend", "owner-setup"}
    input.plan.observation.state.A == "pending"
}

default bootstrap_allow := false
bootstrap_allow if {
    input.kind == "bootstrap"
    input.mode == "bootstrap"
    input.plan.candidateRoute == "R4"
    is_boolean(input.initializeDatabase)
    is_boolean(input.resumeAuthOnly)
    bootstrap_resume_valid
    is_array(input.plan.requiredApprovals)
    sort(input.plan.requiredApprovals) == sort(bootstrap_grants)
}
bootstrap_allow if {
    input.kind == "bootstrap"
    input.mode in {"publish-frontend", "owner-setup", "prepare-activation"}
    input.plan.candidateRoute == "R5"
    input.initializeDatabase == false
    input.resumeAuthOnly == false
    is_array(input.plan.requiredApprovals)
    sort(input.plan.requiredApprovals) == ["owner-enrollment"]
    input.plan.observation.state.H == "ready"
    input.plan.observation.state.D == "compatible"
    input.plan.observation.state.B in {"absent", "setup"}
    owner_state_valid
}

decision := {"kind": "bootstrap", "allow": bootstrap_allow, "grants": bootstrap_grants} if {
    input.kind == "bootstrap"
}

default compatible_allow := false
compatible_base if {
    input.kind == "compatibility"
    is_object(input.candidate)
    is_object(input.installed)
    is_number(input.deployedUiEpoch)
    floor(input.deployedUiEpoch) == input.deployedUiEpoch
    input.deployedUiEpoch > 0
    input.candidate.apiEpoch == input.deployedUiEpoch
    input.installed.apiEpoch == input.deployedUiEpoch
    input.candidate.profile == input.installed.profile
    input.candidate.platform == input.installed.platform
    input.candidate.persistenceFormat == input.installed.persistenceFormat
    input.candidate.migrationFingerprint == input.installed.migrationFingerprint
    is_string(input.candidateImage)
    is_string(input.installedImage)
    input.candidateImage != ""
    input.installedImage != ""
}
compatible_allow if {
    compatible_base
    input.candidateImage == input.installedImage
    input.candidate == input.installed
}
compatible_allow if {
    compatible_base
    input.candidateImage != input.installedImage
    input.candidate.sourceSha != input.installed.sourceSha
    input.newerVersion == true
}
decision := {"kind": "compatibility", "allow": compatible_allow, "unchanged": unchanged} if {
    input.kind == "compatibility"
    unchanged := input.candidateImage == input.installedImage
}

# R4/R5 operation selection is a separate CLI-facing authorization contract.
# Never weaken independent receipt authentication, freshness or approved grants.
initial_guard if {
    input.kind == "initial-operation"
    is_object(input.state)
    input.state.A != "ready"
    input.state.A != "unprepared"
    is_array(input.blockers)
    every reason in input.blockers {
        reason == "approval-required"
    }
    input.state.M == "ready"
    input.state.T == "none"
    input.publicProtocolEnabled == false
}
initial_operation := "initializeDatabase" if {
    initial_guard
    input.route == "R4"
    sort(input.approvals) == ["bootstrap", "database-initialization"]
    input.state.A == "absent"
    input.state.D == "absent"
    input.databaseState in {"absent", "missing"}
    input.state.B == "absent"
} else := "resumeAuthOnly" if {
    initial_guard
    input.route == "R4"
    sort(input.approvals) == ["bootstrap", "database-initialization"]
    input.state.A == "absent"
    input.state.H == "ready"
    input.state.D == "compatible"
    input.state.B == "absent"
    input.bootstrapResume == true
} else := "publishFrontend" if {
    initial_guard
    input.route == "R5"
    sort(input.approvals) == ["owner-enrollment"]
    input.state.H == "ready"
    input.state.D == "compatible"
    input.state.A == "pending"
    input.state.B in {"absent", "setup"}
    input.state.F in {"absent", "compatible"}
} else := "publishFrontend" if {
    initial_guard
    input.route == "R5"
    sort(input.approvals) == ["owner-enrollment"]
    input.state.H == "ready"
    input.state.D == "compatible"
    input.state.A == "pending"
    input.state.B in {"absent", "setup"}
    input.state.F == "incompatible"
    input.frontendState == "running"
    input.frontendPresent == true
    input.backendPresent == false
}

decision := {"kind": "initial-operation", "allow": true, "operation": initial_operation} if {
    input.kind == "initial-operation"
    initial_operation
}
decision := {"kind": "initial-operation", "allow": false, "operation": "denied"} if {
    input.kind == "initial-operation"
    not initial_operation
}
