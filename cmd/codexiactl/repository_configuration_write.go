package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/go-github/v93/github"
)

type repositoryVariableCreation struct {
	name, value string
}

// GitHub repository variables are public configuration, not secrets.
// Existing values are never overwritten by the first-install path.
func planMissingRepositoryVariables(current, desired repositoryDeploymentConfig) ([]repositoryVariableCreation, error) {
	if desired.PublicOrigin == nil || desired.ManagementHostname == nil ||
		!validDeploymentHostnames(*desired.PublicOrigin, *desired.ManagementHostname) {
		return nil, refused("Repository deployment hostname inputs must be valid before approval")
	}
	var writes []repositoryVariableCreation
	for _, item := range []struct {
		name      string
		old, next *string
	}{
		{publicOriginVariable, current.PublicOrigin, desired.PublicOrigin},
		{managementHostnameVariable, current.ManagementHostname, desired.ManagementHostname},
	} {
		if item.old != nil {
			if *item.old != *item.next {
				return nil, refused("Repository Variable " + item.name + " already has a different value. Existing deployment settings require the protected migration path")
			}
			continue
		}
		writes = append(writes, repositoryVariableCreation{name: item.name, value: *item.next})
	}
	return writes, nil
}

func sameRepositoryDeploymentConfig(a, b repositoryDeploymentConfig) bool {
	equal := func(x, y *string) bool {
		if x == nil || y == nil {
			return x == nil && y == nil
		}
		return *x == *y
	}
	return equal(a.PublicOrigin, b.PublicOrigin) && equal(a.ManagementHostname, b.ManagementHostname)
}

func (g *githubControl) requireRepositoryVariableWriteDelegation(ctx context.Context) error {
	installations, err := g.installations(ctx)
	if err != nil {
		return err
	}
	for _, installation := range installations {
		if installation.GetID() != g.target.InstallationID {
			continue
		}
		if installation.GetPermissions().GetActionsVariables() == "write" {
			return nil
		}
		break
	}
	return needsAction("The selected GitHub App installation has not granted Repository Variables write. The App maintainer must approve the Actions Variables permission before CTL may register deployment settings")
}

// registerMissingRepositoryDeploymentConfig is used by the guided installer
// after it has observed repository scope. It cannot modify existing values.
// A partial failure must be reobserved; GitHub provides no multi-variable
// transaction, so this method never guesses the resulting state.
func (g *githubControl) registerMissingRepositoryDeploymentConfig(
	ctx context.Context, o operator, observed, desired repositoryDeploymentConfig,
) error {
	if _, err := desired.identity(g.target); err != nil {
		return err
	}
	writes, err := planMissingRepositoryVariables(observed, desired)
	if err != nil || len(writes) == 0 {
		return err
	}
	if err := g.requireApprovedTarget(ctx, false); err != nil {
		return err
	}
	if err := g.requireRepositoryVariableWriteDelegation(ctx); err != nil {
		return err
	}
	for _, write := range writes {
		o.Notice(fmt.Sprintf("Create Repository Variable %s = %s in %s", write.name, write.value, g.target.FullName()))
	}
	if err := requireApproval(o, "Create the listed repository-scoped deployment variables? Existing values will not be overwritten."); err != nil {
		return err
	}

	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	window := g.settingsWriter
	if window == nil {
		return errGitHubSettingsWriterUnavailable
	}
	current, err := g.readRepositoryDeploymentConfig(ctx)
	if err != nil {
		return err
	}
	if !sameRepositoryDeploymentConfig(current, observed) {
		return refused("Repository Variables changed after the approved observation; replan before writing")
	}
	if err := window.verify(ctx); err != nil {
		return err
	}
	for _, write := range writes {
		_, resp, err := g.client.Actions.GetRepoVariable(ctx, g.target.Owner, deploymentRepositoryName, write.name)
		if githubStatus(resp) != http.StatusNotFound {
			if err == nil {
				return refused("Repository Variable " + write.name + " was created by another writer; reobserve before continuing")
			}
			return githubFailure("verify repository variable absence for "+write.name, resp, err)
		}
		if err := window.verify(ctx); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		resp, err = g.client.Actions.CreateRepoVariable(ctx, g.target.Owner, deploymentRepositoryName,
			github.ActionsCreateVariableRequest{Name: write.name, Value: write.value})
		if err != nil || githubStatus(resp) != http.StatusCreated {
			return errors.Join(needsAction("Repository Variable registration is unresolved; reobserve the selected repository before retrying"),
				githubFailure("create Repository Variable "+write.name, resp, err))
		}
		created, resp, err := g.client.Actions.GetRepoVariable(ctx, g.target.Owner, deploymentRepositoryName, write.name)
		if err != nil || created == nil || created.Name != write.name || created.Value != write.value {
			return errors.Join(needsAction("Repository Variable registration could not be verified; reobserve before retrying"),
				githubFailure("verify created Repository Variable "+write.name, resp, err))
		}
	}
	confirmed, err := g.readRepositoryDeploymentConfig(ctx)
	if err != nil {
		return err
	}
	if !sameRepositoryDeploymentConfig(confirmed, desired) {
		return needsAction("Repository Variable registration was only partially confirmed; reobserve and reconcile before deployment")
	}
	return nil
}
