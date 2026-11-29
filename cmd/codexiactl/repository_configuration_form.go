package main

import (
	"errors"
	"strings"

	"charm.land/huh/v2"
	"golang.org/x/term"
)

// The terminal asks for a DNS host, while Repository Variables keep the
// canonical HTTPS origin. The scheme is fixed, not an operator choice.
func canonicalPublicOriginInput(input string) (string, error) {
	value := strings.TrimSpace(input)
	if !strings.Contains(value, "://") {
		value = "https://" + value
	}
	if !validPublicOrigin(value) {
		return "", errors.New("enter a DNS hostname (example.org) or canonical https://example.org without a path, port or trailing slash")
	}
	return value, nil
}

func validateManagementInput(origin, input string) error {
	host := strings.TrimSpace(input)
	if !validDNSHostname(host) {
		return errors.New("enter a lowercase DNS hostname (ssh.example.org) without https://, a port or a path")
	}
	if !validDeploymentHostnames(origin, host) {
		return errors.New("the management hostname must differ from the public hostname")
	}
	return nil
}

// For non-Huh terminals, a blank line safely cancels; a nonempty invalid
// value displays the exact validation error and can be corrected in place.
func askValidatedLine(ask func(string) (string, error), prompt string, validate func(string) error) (string, error) {
	for {
		answer, err := ask(prompt)
		if err != nil {
			return "", err
		}
		answer = strings.TrimSpace(answer)
		if answer == "" {
			return "", needsAction("Input canceled. Rerun the command to continue.")
		}
		if err := validate(answer); err != nil {
			prompt = err.Error() + ". Retry, or press Enter to cancel:"
			continue
		}
		return answer, nil
	}
}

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
	// Existing values are authoritative and may only be changed by a
	// separately approved migration, not initial configuration.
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
	if desired.PublicOrigin != nil && !validPublicOrigin(*desired.PublicOrigin) ||
		desired.ManagementHostname != nil && !validDNSHostname(*desired.ManagementHostname) {
		return repositoryDeploymentConfig{}, refused("Existing Repository Variables are invalid; initial input cannot replace them")
	}
	if desired.PublicOrigin == nil {
		answer, err := askValidatedLine(ask, "Public DNS hostname (example.org; https:// added automatically; Enter cancels):", func(value string) error {
			origin, err := canonicalPublicOriginInput(value)
			if err == nil && desired.ManagementHostname != nil {
				return validateManagementInput(origin, *desired.ManagementHostname)
			}
			return err
		})
		if err != nil {
			return repositoryDeploymentConfig{}, err
		}
		origin, err := canonicalPublicOriginInput(answer)
		if err != nil {
			return repositoryDeploymentConfig{}, err
		}
		desired.PublicOrigin = &origin
	}
	if desired.ManagementHostname == nil {
		answer, err := askValidatedLine(ask, "Management SSH DNS hostname (ssh.example.org; no https://; Enter cancels):", func(value string) error {
			return validateManagementInput(*desired.PublicOrigin, value)
		})
		if err != nil {
			return repositoryDeploymentConfig{}, err
		}
		desired.ManagementHostname = &answer
	}
	return desired, nil
}

// Huh owns the input and its immediate validation. Existing variables are
// read-only; only missing inputs become editable fields.
func (t *terminal) RepositoryDeploymentConfigForm(current repositoryDeploymentConfig) (repositoryDeploymentConfig, error) {
	_, height, sizeErr := term.GetSize(t.fd)
	if !supportsForms(t.fd) || sizeErr != nil || height < 12 {
		return askMissingRepositoryDeploymentConfig(t.askLine, current)
	}
	desired := current
	var fields []huh.Field
	var originInput, management string
	originDescription := "Public DNS hostname. HTTPS is automatic; full https://example.org also accepted."
	if current.ManagementHostname != nil {
		originDescription += "\nExisting CODEXIA_MANAGEMENT_HOSTNAME (read-only): " + safeTerminalText(*current.ManagementHostname)
	}
	managementDescription := "Management SSH DNS hostname, no https://, port or path."
	if current.PublicOrigin != nil {
		managementDescription += "\nExisting CODEXIA_PUBLIC_ORIGIN (read-only): " + safeTerminalText(*current.PublicOrigin)
	}
	if current.PublicOrigin == nil {
		fields = append(fields, huh.NewInput().
			Title("Public hostname (CODEXIA_PUBLIC_ORIGIN)").
			Description(originDescription).
			Placeholder("codexia.example.org").
			CharLimit(512).
			Validate(func(value string) error {
				origin, err := canonicalPublicOriginInput(value)
				if err == nil && current.ManagementHostname != nil {
					return validateManagementInput(origin, *current.ManagementHostname)
				}
				return err
			}).
			Value(&originInput))
	}
	if current.ManagementHostname == nil {
		fields = append(fields, huh.NewInput().
			Title("Management SSH hostname (CODEXIA_MANAGEMENT_HOSTNAME)").
			Description(managementDescription).
			Placeholder("ssh.example.org").
			CharLimit(512).
			Validate(func(value string) error {
				publicOrigin := originInput
				if current.PublicOrigin != nil {
					publicOrigin = *current.PublicOrigin
				} else {
					var err error
					publicOrigin, err = canonicalPublicOriginInput(publicOrigin)
					if err != nil {
						return err
					}
				}
				return validateManagementInput(publicOrigin, value)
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
		origin, err := canonicalPublicOriginInput(originInput)
		if err != nil {
			return repositoryDeploymentConfig{}, err
		}
		desired.PublicOrigin = &origin
	}
	if current.ManagementHostname == nil {
		management = strings.TrimSpace(management)
		desired.ManagementHostname = &management
	}
	return desired, nil
}
