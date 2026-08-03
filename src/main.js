const core = require('@actions/core');
const github = require('@actions/github');
const path = require('path');
const { VeracodeClient } = require('./veracode-client');
const { inventoryRepository } = require('./repo-inventory');

function parseBooleanInput(value, defaultValue = false) {
  if (!value || value.trim() === '') {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'y';
}

function compactLanguageMetadata(languageBytes, maxEntries = 12) {
  const sortedEntries = Object.entries(languageBytes || {}).sort((a, b) => b[1] - a[1]).slice(0, maxEntries);
  return Object.fromEntries(sortedEntries);
}

function compactBuildDefinitionsMetadata(buildDefinitions, maxEntries = 12) {
  return (buildDefinitions || [])
    .slice(0, maxEntries)
    .map((definition) => `${definition.type}:${definition.path}`);
}

function expandBuildDefinitionsMetadata(buildDefinitions) {
  if (!Array.isArray(buildDefinitions)) {
    return [];
  }
  return buildDefinitions
    .map((definition) => {
      if (definition && typeof definition === 'object' && typeof definition.type === 'string' && typeof definition.path === 'string') {
        return definition;
      }
      if (typeof definition === 'string') {
        const separatorIndex = definition.indexOf(':');
        if (separatorIndex > 0 && separatorIndex < definition.length - 1) {
          return {
            type: definition.slice(0, separatorIndex),
            path: definition.slice(separatorIndex + 1),
          };
        }
      }
      return null;
    })
    .filter(Boolean);
}

function parseCsvInput(value) {
  if (!value || value.trim() === '') {
    return [];
  }
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function safeJsonParse(value, fallback = null) {
  if (!value || typeof value !== 'string') {
    return fallback;
  }
  try {
    return JSON.parse(value);
  } catch (error) {
    return fallback;
  }
}

function truncateForMetadata(value, maxLength) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (serialized.length <= maxLength) {
    return serialized;
  }
  const suffix = '...[truncated]';
  const availableLength = Math.max(0, maxLength - suffix.length);
  return `${serialized.slice(0, availableLength)}${suffix}`;
}

function customFieldsToArray(rawCustomFields) {
  if (!Array.isArray(rawCustomFields)) {
    return [];
  }

  return rawCustomFields
    .map((field) => {
      if (!field || typeof field !== 'object') {
        return null;
      }
      if (typeof field.name === 'string') {
        return { name: field.name, value: field.value == null ? '' : String(field.value) };
      }

      const customFieldName = field.app_custom_field_name?.name;
      if (typeof customFieldName === 'string') {
        return { name: customFieldName, value: field.value == null ? '' : String(field.value) };
      }
      return null;
    })
    .filter(Boolean);
}

function customFieldsToMap(customFields) {
  const map = {};
  for (const field of customFieldsToArray(customFields)) {
    map[field.name] = field.value;
  }
  return map;
}

function upsertCustomField(customFields, fieldName, fieldValue, maxLength) {
  if (!fieldName) {
    return false;
  }
  const truncatedValue = truncateForMetadata(fieldValue, maxLength);
  const index = customFields.findIndex((field) => field.name === fieldName);
  if (index >= 0) {
    if (customFields[index].value === truncatedValue) {
      return false;
    }
    customFields[index].value = truncatedValue;
    return true;
  }
  customFields.push({ name: fieldName, value: truncatedValue });
  return true;
}

function buildProfileForUpdate(existingProfile, customFields) {
  const allowedKeys = [
    'name',
    'business_criticality',
    'business_unit',
    'business_owners',
    'policies',
    'teams',
    'description',
    'tags',
    'settings',
    'custom_kms_alias',
    'archer_app_name',
  ];

  const profile = {};
  for (const key of allowedKeys) {
    if (existingProfile[key] !== undefined && existingProfile[key] !== null) {
      profile[key] = existingProfile[key];
    }
  }

  if (!profile.name) {
    throw new Error('Cannot update profile because profile.name is missing.');
  }
  if (!profile.business_criticality) {
    profile.business_criticality = 'MEDIUM';
  }

  profile.custom_fields = customFields;
  return profile;
}

function getPrimaryLanguage(languageBytes) {
  const entries = Object.entries(languageBytes || {});
  if (entries.length === 0) {
    return '';
  }
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0][0];
}

function normalizeBusinessCriticality(value) {
  if (!value) {
    return 'MEDIUM';
  }
  return value.trim().toUpperCase().replace(/\s+/g, '_');
}

function deriveWorkflowConfig({ application, inventory, repositoryFullName }) {
  const profile = application.profile || {};
  const primaryPolicy = Array.isArray(profile.policies) && profile.policies.length > 0 ? profile.policies[0] : null;
  const primaryLanguage = getPrimaryLanguage(inventory.languageBytes);

  return {
    version: 1,
    repository: repositoryFullName,
    application_guid: application.guid || null,
    application_name: profile.name || null,
    business_criticality: profile.business_criticality || null,
    policy_guid: primaryPolicy?.guid || null,
    primary_language: primaryLanguage || null,
    package_manager: inventory.packageManagers[0] || null,
    has_non_github_build_definitions: inventory.nonGithubBuildDefinitions.length > 0,
  };
}

function extractInventoryFromMetadata(customFieldMap, fieldNames) {
  const languages = safeJsonParse(customFieldMap[fieldNames.languages], {});
  const packageManagers = safeJsonParse(customFieldMap[fieldNames.packageManagers], []);
  const buildDefinitions = safeJsonParse(customFieldMap[fieldNames.buildDefinitions], []);

  return {
    languageBytes: languages && typeof languages === 'object' ? languages : {},
    packageManagers: Array.isArray(packageManagers) ? packageManagers : [],
    nonGithubBuildDefinitions: expandBuildDefinitionsMetadata(buildDefinitions),
    scannedFileCount: 0,
  };
}

function getInputs() {
  const repositoryFullName = `${github.context.repo.owner}/${github.context.repo.repo}`;
  const inventoryPath = core.getInput('inventory_path') || process.env.GITHUB_WORKSPACE || process.cwd();
  const metadataFieldNames = {
    languages: core.getInput('languages_metadata_field') || 'repo_languages',
    packageManagers: core.getInput('package_managers_metadata_field') || 'repo_package_managers',
    buildDefinitions: core.getInput('build_definitions_metadata_field') || 'repo_build_definitions',
    workflowConfig: core.getInput('workflow_config_metadata_field') || 'workflow_config',
  };

  return {
    apiId: core.getInput('veracode_api_id', { required: true }),
    apiKey: core.getInput('veracode_api_key', { required: true }),
    apiBaseUrl: core.getInput('veracode_api_base_url') || 'https://api.veracode.com',
    applicationName: core.getInput('application_name') || repositoryFullName,
    businessCriticality: normalizeBusinessCriticality(core.getInput('business_criticality')),
    businessUnitGuid: core.getInput('business_unit_guid'),
    policyGuid: core.getInput('policy_guid'),
    teamGuids: parseCsvInput(core.getInput('team_guids')),
    applicationDescription: core.getInput('application_description'),
    inventoryPath: path.resolve(inventoryPath),
    refreshInventory: parseBooleanInput(core.getInput('refresh_inventory'), false),
    updateCustomMetadata: parseBooleanInput(core.getInput('update_custom_metadata'), true),
    metadataFieldNames,
    customMetadataMaxLength: parsePositiveInteger(core.getInput('custom_metadata_max_length'), 255),
    repositoryFullName,
  };
}

async function run() {
  try {
    const inputs = getInputs();
    console.log(inputs.apiId)
    const veracode = new VeracodeClient({
      apiId: inputs.apiId,
      apiKey: inputs.apiKey,
      apiBaseUrl: inputs.apiBaseUrl,
    });

    core.info(`Looking up Veracode Application Profile by exact name: ${inputs.applicationName}`);
    let application = await veracode.getApplicationByExactName(inputs.applicationName);
    let applicationCreated = false;
    let inventory;

    if (!application) {
      core.info('Application Profile not found. Running repository inventory and creating profile.');
      inventory = await inventoryRepository(inputs.inventoryPath);
      const initialCustomFields = [];
      upsertCustomField(
        initialCustomFields,
        inputs.metadataFieldNames.languages,
        compactLanguageMetadata(inventory.languageBytes),
        inputs.customMetadataMaxLength
      );
      upsertCustomField(
        initialCustomFields,
        inputs.metadataFieldNames.packageManagers,
        inventory.packageManagers,
        inputs.customMetadataMaxLength
      );
      upsertCustomField(
        initialCustomFields,
        inputs.metadataFieldNames.buildDefinitions,
        compactBuildDefinitionsMetadata(inventory.nonGithubBuildDefinitions),
        inputs.customMetadataMaxLength
      );

      const createProfile = {
        name: inputs.applicationName,
        business_criticality: inputs.businessCriticality,
      };
      if (inputs.businessUnitGuid) {
        createProfile.business_unit = { guid: inputs.businessUnitGuid };
      }
      if (inputs.policyGuid) {
        createProfile.policies = [{ guid: inputs.policyGuid }];
      }
      if (inputs.teamGuids.length > 0) {
        createProfile.teams = inputs.teamGuids.map((guid) => ({ guid }));
      }
      if (inputs.applicationDescription) {
        createProfile.description = inputs.applicationDescription;
      }
      if (initialCustomFields.length > 0) {
        createProfile.custom_fields = initialCustomFields;
      }

      let createdProfile;
      try {
        createdProfile = await veracode.createApplication(createProfile);
      } catch (error) {
        throw new Error(
          `Failed to create application profile. Ensure required create fields are configured for your org (for example policy, business unit, and teams): ${error.message}`
        );
      }
      const createdGuid = createdProfile?.guid || createdProfile?.profile?.guid;
      if (!createdGuid) {
        throw new Error('Application profile create call succeeded but did not return a profile GUID.');
      }
      application = await veracode.getApplicationByGuid(createdGuid);
      applicationCreated = true;
    } else {
      core.info(`Application Profile found: ${application.guid}`);
    }

    const profile = application.profile || {};
    const existingCustomFields = customFieldsToArray(profile.custom_fields || profile.custom_field_values);
    const existingCustomFieldMap = customFieldsToMap(existingCustomFields);

    if (!inventory || inputs.refreshInventory) {
      if (inputs.refreshInventory || applicationCreated) {
        core.info(`Running repository inventory at ${inputs.inventoryPath}`);
        inventory = await inventoryRepository(inputs.inventoryPath);
      } else {
        inventory = extractInventoryFromMetadata(existingCustomFieldMap, inputs.metadataFieldNames);
        const hasInventoryMetadata =
          Object.keys(inventory.languageBytes).length > 0 ||
          inventory.packageManagers.length > 0 ||
          inventory.nonGithubBuildDefinitions.length > 0;
        if (!hasInventoryMetadata) {
          core.info(`Inventory metadata missing. Running repository inventory at ${inputs.inventoryPath}`);
          inventory = await inventoryRepository(inputs.inventoryPath);
        }
      }
    }

    const storedWorkflowConfig = safeJsonParse(existingCustomFieldMap[inputs.metadataFieldNames.workflowConfig], null);
    let workflowConfigSource = 'custom_metadata';
    let workflowConfig = storedWorkflowConfig;
    if (!workflowConfig || typeof workflowConfig !== 'object') {
      workflowConfigSource = 'derived';
      workflowConfig = deriveWorkflowConfig({
        application,
        inventory,
        repositoryFullName: inputs.repositoryFullName,
      });
    }

    let customFieldChanges = false;
    if (inputs.updateCustomMetadata) {
      customFieldChanges =
        upsertCustomField(
          existingCustomFields,
          inputs.metadataFieldNames.languages,
          compactLanguageMetadata(inventory.languageBytes),
          inputs.customMetadataMaxLength
        ) || customFieldChanges;
      customFieldChanges =
        upsertCustomField(
          existingCustomFields,
          inputs.metadataFieldNames.packageManagers,
          inventory.packageManagers,
          inputs.customMetadataMaxLength
        ) || customFieldChanges;
      customFieldChanges =
        upsertCustomField(
          existingCustomFields,
          inputs.metadataFieldNames.buildDefinitions,
          compactBuildDefinitionsMetadata(inventory.nonGithubBuildDefinitions),
          inputs.customMetadataMaxLength
        ) || customFieldChanges;
      customFieldChanges =
        upsertCustomField(
          existingCustomFields,
          inputs.metadataFieldNames.workflowConfig,
          workflowConfig,
          inputs.customMetadataMaxLength
        ) || customFieldChanges;

      if (customFieldChanges) {
        core.info('Updating custom metadata fields on application profile.');
        const updateProfile = buildProfileForUpdate(profile, existingCustomFields);
        await veracode.updateApplication(application.guid, updateProfile);
      } else {
        core.info('Custom metadata fields are already up to date.');
      }
    } else {
      core.info('Skipping custom metadata updates because update_custom_metadata=false.');
    }

    const primaryLanguage = getPrimaryLanguage(inventory.languageBytes);
    const profilePolicy = Array.isArray(profile.policies) && profile.policies.length > 0 ? profile.policies[0] : null;

    core.setOutput('application_guid', application.guid || '');
    core.setOutput('application_name', profile.name || inputs.applicationName);
    core.setOutput('application_created', String(applicationCreated));
    core.setOutput('business_criticality', profile.business_criticality || '');
    core.setOutput('policy_guid', profilePolicy?.guid || '');
    core.setOutput('primary_language', primaryLanguage || '');
    core.setOutput('languages_by_bytes', JSON.stringify(inventory.languageBytes));
    core.setOutput('package_managers', JSON.stringify(inventory.packageManagers));
    core.setOutput('non_github_build_definitions', JSON.stringify(inventory.nonGithubBuildDefinitions));
    core.setOutput('workflow_config_json', JSON.stringify(workflowConfig));
    core.setOutput('workflow_config_source', workflowConfigSource);
  } catch (error) {
    core.setFailed(error.message);
  }
}

module.exports = {
  run,
};
