package main

import "context"

// Init must authorize every supported convergence operation before observing
// the edge: the actual resource diff is not known until after sign-in.
// The grant does not authorize a mutation without the existing write guards
// and separate operation approvals. Read-only commands use zero requirements.
func initCloudflareRequirements() cfDeviceRequirements {
	return cfDeviceRequirements{
		accountTokenCreate: true, accessTokenWrite: true,
		workerScriptsWrite: true, managedTunnel: true,
		managedAccess: true, managedDNS: true,
		allowTemporaryObservation: true, routeWrite: true,
	}
}

func startCloudflareSession(ctx context.Context, o operator, host, managementHost string, requirements cfDeviceRequirements) (*cfRuntime, error) {
	runtime, err := prepareCloudflareRuntime(ctx)
	if err != nil {
		return nil, err
	}
	if err := runtime.deviceLogin(ctx, o, host, managementHost, requirements); err != nil {
		if cleanupErr := runtime.close(); cleanupErr != nil {
			o.Notice(cleanupErr.Error())
		}
		return nil, err
	}
	return runtime, nil
}
