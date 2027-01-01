#!/usr/bin/env bash
# Use the same SDK list as Gradle. Extract each installer once, outside Gradle's transform cache.
set -euo pipefail

properties=clion/plugin/gradle.properties
base=$(sed -n 's/^clionVersion=//p' "$properties")
additional=$(sed -n 's/^additionalClionVersions=//p' "$properties")
# A missing property must not silently reduce the verifier matrix.
: "${base:?Missing clionVersion}" "${additional:?Missing additionalClionVersions}"
IFS=, read -ra versions <<< "$base,$additional"
root="$RUNNER_TEMP/clion-sdks"
mkdir -p "$root"

install_sdk() {
    local version=$1 file="CLion-$1.tar.gz"
    local url="https://download.jetbrains.com/cpp/$file"
    cd "$root"
    curl -fsSL --retry 3 "$url.sha256" -o "$file.sha256"
    curl -fsSL --retry 3 "$url" -o "$file"
    sha256sum --check "$file.sha256"
    mkdir "$version"
    tar -xzf "$file" --strip-components=1 -C "$version"
    rm "$file" "$file.sha256"
    echo "Extracted CLion $version after ${SECONDS}s"
}

pids=()
paths=()
for version in "${versions[@]}"; do
    [[ $version =~ ^[0-9]+(\.[0-9]+)+$ ]]
    paths+=("$root/$version")
    if [[ ! -f $root/$version/product-info.json ]]; then
        install_sdk "$version" &
        pids+=("$!")
    fi
done
for pid in "${pids[@]}"; do wait "$pid"; done
for sdk in "${paths[@]}"; do
    jq -er 'select(.productCode == "CL") | .buildNumber' "$sdk/product-info.json"
done

# The current IDE is also verified by current(). Pass every other SDK to ides.local().
{
    echo "CLION_HOME=${paths[0]}"
    (IFS=,; echo "CLION_VERIFIER_IDES=${paths[*]:1}")
} >> "$GITHUB_ENV"
