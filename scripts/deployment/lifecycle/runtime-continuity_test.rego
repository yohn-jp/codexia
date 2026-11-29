package codexia.deployment.continuity

import rego.v1

# Native Rego tests: independent inputs with no Node.js evaluator or JSON DSL.
first := {
    "checkpoint": "first-activation",
    "expectedImageId": "image-a",
    "previous": null,
    "current": {
        "apiContainer": "api-a",
        "apiImage": "image-a",
        "apiHealth": "healthy",
        "apiUnit": "active",
        "quadletSha": "q1",
        "releaseSha": "r1",
        "dbContainer": "db-a",
        "dbImage": "db-image-a",
        "apiWriterCount": 1,
        "databaseSentinel": "not-created",
        "volumes": {
            "postgres": {"name": "pg", "mountpoint": "/pg", "createdAt": "t1"},
            "data": {"name": "data", "mountpoint": "/data", "createdAt": "t2"},
            "history": {"name": "history", "mountpoint": "/history", "createdAt": "t3"},
        },
    },
}

test_first_activation_admitted if {
    allow with input as first
}

test_unrecognized_checkpoint_refused if {
    not allow with input as object.union(first, {"checkpoint": "unknown-transition"})
}

test_unbound_image_refused if {
    not allow with input as object.union(first, {"expectedImageId": "candidate-b"})
}

test_multiple_writers_refused if {
    not allow with input as object.union(first, {
        "current": object.union(first.current, {"apiWriterCount": 2}),
    })
}

test_wrong_previous_refused if {
    not allow with input as object.union(first, {"previous": first.current})
}
