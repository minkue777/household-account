import { createDeploymentTargetCompatibilityApplication } from "../../src/platform/delivery-assurance/application/deploymentTargetCompatibilityApplication";

export function createDeploymentTargetCompatibilityFixture() {
  return createDeploymentTargetCompatibilityApplication("household-ci-example");
}
