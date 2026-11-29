package main

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/require"
)

type repositoryConfigInputFixture struct {
	githubTestOperator
	answers []string
	prompts []string
	err     error
}

func (o *repositoryConfigInputFixture) Ask(prompt string) (string, error) {
	o.prompts = append(o.prompts, prompt)
	if o.err != nil {
		return "", o.err
	}
	if len(o.answers) == 0 {
		return "", nil
	}
	value := o.answers[0]
	o.answers = o.answers[1:]
	return value, nil
}

func TestRepositoryConfigurationCollectsOnlyMissingInputs(t *testing.T) {
	t.Parallel()
	origin := "https://codexia.example.test"
	management := "ssh.example.test"
	for _, tc := range []struct {
		name            string
		current         repositoryDeploymentConfig
		answers         []string
		wantPromptCount int
		wantError       bool
	}{
		{name: "both missing", answers: []string{origin, management}, wantPromptCount: 2},
		{name: "hostname only", answers: []string{"codexia.example.test", management}, wantPromptCount: 2},
		{name: "invalid input corrected", answers: []string{"http://codexia.example.test", "codexia.example.test", management}, wantPromptCount: 3},
		{
			name: "origin present", current: repositoryDeploymentConfig{PublicOrigin: &origin},
			answers: []string{management}, wantPromptCount: 1,
		},
		{
			name: "management present", current: repositoryDeploymentConfig{ManagementHostname: &management},
			answers: []string{origin}, wantPromptCount: 1,
		},
		{name: "already complete", current: repositoryDeploymentConfig{PublicOrigin: &origin, ManagementHostname: &management}},
		{name: "empty input", answers: []string{""}, wantPromptCount: 1, wantError: true},
		{
			name: "invalid origin then canceled", answers: []string{"http://codexia.example.test", ""},
			wantPromptCount: 2, wantError: true,
		},
		{
			name: "same host then canceled", answers: []string{origin, "codexia.example.test", ""},
			wantPromptCount: 3, wantError: true,
		},
		{
			name: "existing empty cannot be replaced", current: repositoryDeploymentConfig{PublicOrigin: new(string)},
			wantPromptCount: 0, wantError: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := &repositoryConfigInputFixture{answers: tc.answers}
			got, err := collectRepositoryDeploymentConfig(o, tc.current)
			if tc.wantError {
				require.Error(t, err)
				require.Nil(t, got.PublicOrigin)
				require.Nil(t, got.ManagementHostname)
			} else {
				require.NoError(t, err)
				require.Equal(t, origin, *got.PublicOrigin)
				require.Equal(t, management, *got.ManagementHostname)
			}
			require.Len(t, o.prompts, tc.wantPromptCount)
		})
	}
}

func TestRepositoryConfigurationPropagatesInputCancellation(t *testing.T) {
	t.Parallel()
	want := errors.New("terminal input canceled")
	o := &repositoryConfigInputFixture{err: want}
	_, err := collectRepositoryDeploymentConfig(o, repositoryDeploymentConfig{})
	require.ErrorIs(t, err, want)
	require.Len(t, o.prompts, 1)
}

type repositoryConfigTamperingForm struct {
	repositoryConfigInputFixture
	result repositoryDeploymentConfig
}

func (o *repositoryConfigTamperingForm) RepositoryDeploymentConfigForm(repositoryDeploymentConfig) (repositoryDeploymentConfig, error) {
	return o.result, nil
}

func TestRepositoryConfigurationRejectsAFormOverwritingAnExistingVariable(t *testing.T) {
	t.Parallel()
	originalOrigin := "https://codexia.example.test"
	otherOrigin := "https://different.example.test"
	originalManagement := "ssh.example.test"
	otherManagement := "alternate.example.test"
	for _, tc := range []struct {
		name     string
		current  repositoryDeploymentConfig
		proposed repositoryDeploymentConfig
	}{
		{
			name: "origin already configured",
			current: repositoryDeploymentConfig{
				PublicOrigin: &originalOrigin,
			},
			proposed: repositoryDeploymentConfig{
				PublicOrigin: &otherOrigin, ManagementHostname: &originalManagement,
			},
		},
		{
			name: "management already configured",
			current: repositoryDeploymentConfig{
				ManagementHostname: &originalManagement,
			},
			proposed: repositoryDeploymentConfig{
				PublicOrigin: &originalOrigin, ManagementHostname: &otherManagement,
			},
		},
		{
			name: "existing management omitted by form",
			current: repositoryDeploymentConfig{
				ManagementHostname: &originalManagement,
			},
			proposed: repositoryDeploymentConfig{
				PublicOrigin: &originalOrigin,
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := &repositoryConfigTamperingForm{result: tc.proposed}
			result, err := collectRepositoryDeploymentConfig(o, tc.current)
			require.ErrorContains(t, err, "cannot be changed")
			require.Nil(t, result.PublicOrigin)
			require.Nil(t, result.ManagementHostname)
		})
	}
}
