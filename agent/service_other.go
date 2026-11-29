//go:build !windows

package main

func runPlatformService(config) (bool, error) {
	return false, nil
}
