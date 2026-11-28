//go:build !linux && !windows

package main

import "errors"

func runPendingUpdate(args []string) (bool, error) {
	if len(args) > 0 && args[0] == "-patchnest-apply-update" {
		return true, errors.New("managed updates support Windows and Linux agents")
	}
	return false, nil
}

func applyStagedUpdate(stagedPath, targetPath, configPath, desiredVersion string) error {
	return errors.New("managed updates support Windows and Linux agents")
}
