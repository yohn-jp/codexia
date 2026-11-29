package main

import (
	"errors"
	"strings"

	"charm.land/huh/v2"
	"golang.org/x/term"
)

// collectRepositoryDeploymentConfig only proposes the missing repository
// inputs. It does not write to GitHub or authorize a deployment.
func collectRepositoryDeploymentConfig(o operator, current repositoryDeploymentConfig) (repositoryDeploymentConfig, error) {
	desired := current
	var err error
	if form, ok := o.(interface {
		RepositoryDeploymentConfigForm(repositoryDeploymentConfig) (repositoryDeploymentConfig, error)
	}); ok {
		desired, err = form.RepositoryDeploymentConfigForm(current)
	} else {
		desired, err = askMissingRepositoryDeploymentConfig(o.Ask, current)
	}
	if err != nil {
		return repositoryDeploymentConfig{}, err
	}
	// Form implementations must never replace an existing nonempty or invalid
	// variable. Existing settings require a separate protected migration.
	if current.PublicOrigin != nil && (desired.PublicOrigin == nil || *desired.PublicOrigin != *current.PublicOrigin) {
		return repositoryDeploymentConfig{}, refused("The existing CODEXIA_PUBLIC_ORIGIN cannot be changed by initial configuration")
	}
	if current.ManagementHostname != nil && (desired.ManagementHostname == nil || *desired.ManagementHostname != *current.ManagementHostname) {
		return repositoryDeploymentConfig{}, refused("The existing CODEXIA_MANAGEMENT_HOSTNAME cannot be changed by initial configuration")
	}
	if desired.PublicOrigin == nil || desired.ManagementHostname == nil ||
		!validDeploymentHostnames(*desired.PublicOrigin, *desired.ManagementHostname) {
		return repositoryDeploymentConfig{}, refused("Repository deployment inputs must be canonical HTTPS origin and distinct DNS management hostname")
	}
	return desired, nil
}

func askMissingRepositoryDeploymentConfig(ask func(string) (string, error), current repositoryDeploymentConfig) (repositoryDeploymentConfig, error) {
	desired := current
	if desired.PublicOrigin == nil {
		answer, err := ask("CODEXIA_PUBLIC_ORIGIN (https://public.example.org):")
		if err != nil {
			return repositoryDeploymentConfig{}, err
		}
		answer = strings.TrimSpace(answer)
		if answer == "" {
			return repositoryDeploymentConfig{}, needsAction("Public HTTPS origin was not entered")
		}
		desired.PublicOrigin = &answer
	}
	if desired.ManagementHostname == nil {
		answer, err := ask("CODEXIA_MANAGEMENT_HOSTNAME (ssh.example.org):")
		if err != nil {
			return repositoryDeploymentConfig{}, err
		}
		answer = strings.TrimSpace(answer)
		if answer == "" {
			return repositoryDeploymentConfig{}, needsAction("Management SSH hostname was not entered")
		}
		desired.ManagementHostname = &answer
	}
	return desired, nil
}

// Use the same Huh presentation and terminal lifetime as every other CTL
// input. The two fields are a single form when terminal dimensions permit;
// the established line-mode path remains available for narrow SSH terminals.
func (t *terminal) RepositoryDeploymentConfigForm(current repositoryDeploymentConfig) (repositoryDeploymentConfig, error) {
	_, height, sizeErr := term.GetSize(t.fd)
	if !supportsForms(t.fd) || sizeErr != nil || height < 12 {
		return askMissingRepositoryDeploymentConfig(t.askLine, current)
	}
	desired := current
	var fields []huh.Field
	var origin, management string
	if current.PublicOrigin == nil {
		fields = append(fields, huh.NewInput().
			Title("CODEXIA_PUBLIC_ORIGIN").
			Description("Canonical HTTPS origin for the selected repository").
			CharLimit(512).
			Validate(func(value string) error {
				if !validPublicOrigin(strings.TrimSpace(value)) {
					return errors.New("enter a canonical HTTPS origin without a path, port, query or trailing slash")
				}
				return nil
			}).
			Value(&origin))
	}
	if current.ManagementHostname == nil {
		fields = append(fields, huh.NewInput().
			Title("CODEXIA_MANAGEMENT_HOSTNAME").
			Description("Distinct DNS hostname for the management SSH ingress").
			CharLimit(512).
			Validate(func(value string) error {
				publicOrigin := origin
				if current.PublicOrigin != nil {
					publicOrigin = *current.PublicOrigin
				}
				if !validDeploymentHostnames(strings.TrimSpace(publicOrigin), strings.TrimSpace(value)) {
					return errors.New("enter a lowercase DNS hostname distinct from the public HTTPS origin")
				}
				return nil
			}).
			Value(&management))
	}
	if len(fields) == 0 {
		return desired, nil
	}
	if err := t.runForm(fields...); err != nil {
		return repositoryDeploymentConfig{}, err
	}
	if current.PublicOrigin == nil {
		origin = strings.TrimSpace(origin)
		desired.PublicOrigin = &origin
	}
	if current.ManagementHostname == nil {
		management = strings.TrimSpace(management)
		desired.ManagementHostname = &management
	}
	return desired, nil
}
