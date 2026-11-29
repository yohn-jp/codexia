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
	if desired.PublicOrigin == nil || !validPublicOrigin(*desired.PublicOrigin) {
		return repositoryDeploymentConfig{}, refused("CODEXIA_PUBLIC_ORIGIN was not received as a canonical HTTPS origin; no settings were changed")
	}
	if desired.ManagementHostname == nil || !validDNSHostname(*desired.ManagementHostname) {
		return repositoryDeploymentConfig{}, refused("CODEXIA_MANAGEMENT_HOSTNAME was not received as a canonical DNS hostname; no settings were changed")
	}
	if !validDeploymentHostnames(*desired.PublicOrigin, *desired.ManagementHostname) {
		return repositoryDeploymentConfig{}, refused("CODEXIA_MANAGEMENT_HOSTNAME must differ from CODEXIA_PUBLIC_ORIGIN; no settings were changed")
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
	originDescription := "Canonical HTTPS origin for the selected repository (no trailing slash)"
	if current.ManagementHostname != nil {
		originDescription += "\nExisting CODEXIA_MANAGEMENT_HOSTNAME (read-only): " + safeTerminalText(*current.ManagementHostname)
	}
	managementDescription := "Distinct DNS hostname for the management SSH ingress"
	if current.PublicOrigin != nil {
		managementDescription += "\nExisting CODEXIA_PUBLIC_ORIGIN (read-only): " + safeTerminalText(*current.PublicOrigin)
	}
	if current.PublicOrigin == nil {
		fields = append(fields, huh.NewInput().
			Title("CODEXIA_PUBLIC_ORIGIN").
			Description(originDescription).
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
			Description(managementDescription).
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
