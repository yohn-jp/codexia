package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/go-github/v93/github"
)

const (
	publicOriginVariable       = "CODEXIA_PUBLIC_ORIGIN"
	managementHostnameVariable = "CODEXIA_MANAGEMENT_HOSTNAME"
)

// A successful repository-scoped inventory distinguishes missing from empty.
// A failed inventory must not be used as evidence of absence.
type repositoryDeploymentConfig struct {
	PublicOrigin       *string
	ManagementHostname *string
}

func (g *githubControl) readRepositoryDeploymentConfig(ctx context.Context) (repositoryDeploymentConfig, error) {
	var result repositoryDeploymentConfig
	if err := g.verifyRepository(ctx); err != nil {
		return result, err
	}
	seen := make(map[string]bool)
	total := -1
	for page := 1; page != 0; {
		if page > 100 {
			return repositoryDeploymentConfig{}, refused("Repository variable inventory exceeded the page limit")
		}
		list, resp, err := g.client.Actions.ListRepoVariables(ctx, g.target.Owner, deploymentRepositoryName, &github.ListOptions{Page: page, PerPage: 100})
		if err != nil {
			return repositoryDeploymentConfig{}, githubFailure("read Repository Variables (not Environment or Organization Variables)", resp, err)
		}
		if list == nil || resp == nil || list.TotalCount < 0 || (total >= 0 && total != list.TotalCount) {
			return repositoryDeploymentConfig{}, refused("Repository variable inventory is incomplete or changed during observation")
		}
		total = list.TotalCount
		for _, v := range list.Variables {
			if v == nil || v.Name == "" {
				return repositoryDeploymentConfig{}, refused("Repository variable inventory contains invalid metadata")
			}
			name := strings.ToUpper(v.Name)
			if seen[name] {
				return repositoryDeploymentConfig{}, refused("Repository variable inventory contains a duplicate name")
			}
			seen[name] = true
			switch name {
			case publicOriginVariable:
				value := v.Value
				result.PublicOrigin = &value
			case managementHostnameVariable:
				value := v.Value
				result.ManagementHostname = &value
			}
		}
		if resp.NextPage != 0 && resp.NextPage <= page {
			return repositoryDeploymentConfig{}, refused("Repository variable inventory pagination is invalid")
		}
		page = resp.NextPage
	}
	if len(seen) != total {
		return repositoryDeploymentConfig{}, refused("Repository variable inventory is incomplete")
	}
	return result, nil
}

// Identity is independent of source SHA. The canonical encoding is UTF-8 JSON
// with these fields in order, no whitespace or newline, and decimal IDs.
func (c repositoryDeploymentConfig) identity(target githubTarget) (string, error) {
	if c.PublicOrigin == nil || c.ManagementHostname == nil {
		return "", needsAction("Repository Variables CODEXIA_PUBLIC_ORIGIN and CODEXIA_MANAGEMENT_HOSTNAME must be configured")
	}
	if !validDeploymentHostnames(*c.PublicOrigin, *c.ManagementHostname) {
		return "", refused("Repository Variables contain an invalid public origin or management hostname")
	}
	if target.OwnerID <= 0 || target.RepoID <= 0 {
		return "", refused("Deployment configuration requires verified repository and owner IDs")
	}
	value := struct {
		SchemaVersion      int    `json:"schemaVersion"`
		RepositoryID       int64  `json:"repositoryId"`
		OwnerID            int64  `json:"ownerId"`
		PublicOrigin       string `json:"publicOrigin"`
		ManagementHostname string `json:"managementHostname"`
	}{1, target.RepoID, target.OwnerID, *c.PublicOrigin, *c.ManagementHostname}
	data, err := json.Marshal(value)
	if err != nil {
		return "", refused("Could not encode deployment configuration identity")
	}
	return fmt.Sprintf("%x", sha256.Sum256(data)), nil
}

func rejectEnvironmentDeploymentConfigOverrides(snapshot githubSnapshot) error {
	for _, env := range []struct {
		name      string
		variables map[string]string
	}{
		{bootstrapEnvironment, snapshot.Bootstrap.Variables},
		{productionEnvironment, snapshot.Production.Variables},
	} {
		for name := range env.variables {
			if strings.EqualFold(name, publicOriginVariable) || strings.EqualFold(name, managementHostnameVariable) {
				return refused("Environment " + env.name + " shadows an authoritative repository deployment variable " +
					strings.ToUpper(name) + ". Remove the conflicting Environment-scoped input through the approved settings procedure")
			}
		}
	}
	return nil
}
