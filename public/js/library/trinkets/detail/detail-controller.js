TrinketIO.export('library.trinkets.detail.controller', [
  '$scope', '$document', '$state', '$stateParams', 'trinketConfig', 'trinketsApi', 'libraryState', '$timeout',
  '$interval', '$filter', '$window', '$q', 'trinketRoles', 'foldersApi','trinketShare',
  function($scope, $document, $state, $stateParams, config, trinketsApi, libraryState, $timeout, $interval,
           $filter, $window, $q, roles, foldersApi, trinketShare) {
  if (!$stateParams.shortCode) {
    $state.go('list');
  }

  var timers = {}, lastSavedInterval, originalTitle = $document[0].title;

  $($window).scrollTop(0);

  $scope.isSaving   = false;
  $scope.isModified = false;
  $scope.canSave    = false;
  $scope.canCopy    = false;
  $scope.apiReady   = false;
  $scope.saveError  = false;

  $scope.isAdmin    = $scope.role === 'admin' ? true : false;
  $scope.isSnapping = false;

  $scope.trinketApi  = null;
  $scope.embedWidth  = 100;
  $scope.embedHeight = 600;
  $scope.embedHeightClass = 'large';
  $scope.embedCode   = '';
  $scope.embedUrl    = '';
  $scope.externalInit = false;

  $scope.extraOptions     = false;
  $scope.autorunOption    = false;
  $scope.outputOnlyOption = false;
  $scope.toggleCodeOption = false;
  $scope.runOption        = "";
  $scope.runtimeOption    = false;
  $scope.calculatorOption = false;
  $scope.runMode          = "";
  $scope.trinketInFolder  = false;
  $scope.downloadable     = false;

  $scope.blocksOrCode = 'code';

  $scope.folders = libraryState.folders;

  $scope.$on("$destroy", function() {
    $document[0].title = originalTitle;
    if (lastSavedInterval) {
      $interval.cancel(lastSavedInterval);
    }
    for(var key in timers) {
      $timeout.cancel(timers[key]);
    }
    libraryState.folders = $scope.folders;

    $('#publish-slug').off('input', updateSlugOnChange);
    $('#publishTrinket').off('click', publishTrinket);
    $('#unpublishTrinket').off('click', unpublishTrinket);
  });

  lastSavedInterval = $interval(function() {
    if ($scope.trinket) {
      $scope.timeSinceSave = moment($scope.trinket.lastUpdated).fromNow();
    }
  }, 30000);

  $scope.embedSizes = [
    { name: 'small (150 pixels)',  height: 150, class: 'small'  },
    { name: 'medium (400 pixels)', height: 400, class: 'medium' },
    { name: 'large (600 pixels)',  height: 600, class: 'large'  }
  ];

  $scope.info = {
    embedSize          : $scope.embedSizes[2],
    embedStart         : '',
    embedOutputOnly    : '',
    shareOutputOnly    : '',
    embedToggleCode    : '',
    shareToggleCode    : '',
    embedRunOption     : '',
    shareRunOption     : '',
    embedConsoleOption : '',
    shareConsoleOption : '',
    shareRuntimeWorker : '',
    shareRuntimeMain   : '',
    shareCalculator    : '',
    embedRuntimeWorker : '',
    embedRuntimeMain   : '',
    embedCalculator    : '',

    embedRunMenu       : '',
    embedDisplayMenu   : '',
    embedRuntimeMenu   : '',
    embedLayoutMenu    : '',
    shareRunMenu       : '',
    shareRuntimeMenu   : '',
    shareLayoutMenu    : '',
    shareDisplayMenu   : ''
  };

  if (libraryState.lastTrinket) {
    $scope.externalInit = true;
  }

  $scope.updateName = function(value) {
    return trinketsApi.updateName($scope.trinket.id, {name:value})
      .then(function(result) {
        if (result.flash && result.flash.validation && result.flash.validation.name) {
          return result.flash.validation.name;
        };
        $document[0].title = $scope.trinket.name = value;
        libraryState.resetList();
        return;
      });
  }

  // Inline field save used by the Instructions/description editor
  // (description.html onbeforesave="update('description', $data)"). This handler
  // was dropped in an earlier controller refactor, so the description save was a
  // silent no-op; PUT /api/trinkets/{id}/description already backs it.
  $scope.update = function(field, value) {
    if (field === 'description') {
      return trinketsApi.updateDescription($scope.trinket.id, { description: value })
        .then(function() {
          $scope.trinket.description = value;
          libraryState.resetList();
          return;
        });
    }
    return;
  }

  $scope.copy = function() {
    libraryState.lastTrinket      = $scope.trinket;
    libraryState.lastTrinket.code = $scope.trinketApi.serialize().code;
    $scope.trinketApi.destroy();
    $state.go('copy', { shortCode : $scope.trinket.shortCode });
  }

  $scope.addToLibrary = function(trinket) {
    if ($scope.addingToLibrary) return;
    $scope.addingToLibrary = true;
    $scope.trinketApi.addToLibrary(function(trinket) {
      $scope.addingToLibrary = false;
      return $state.go('detail', {shortCode : trinket.shortCode});
    });
  }

  $scope.remove = function() {
    var trinketId = $scope.trinket.id;
    $scope.trinket.remove().then(function() {
      $scope.closeDeleteModal();
      // Remove from cached list so it doesn't show after navigation
      if (libraryState.trinkets) {
        libraryState.trinkets = libraryState.trinkets.filter(function(t) {
          return t.id !== trinketId;
        });
      }
      $scope.trinketApi.destroy();
      $state.go('list');
    });
  }

  $scope.save = function() {
    $scope.saveError = false;

    if ($scope.trinketApi) {
      var startTime;
      if ($scope.isSaving) {
        return;
      }

      $scope.isSaving = true;
      startTime = (new Date()).getTime();

      $scope.trinketApi.save($scope.trinketApi.serialize(), function(error) {
        if (error) {
          $scope.isSaving  = false;
          $scope.saveError = true;
          $scope.$apply();
          $('#trinketSaveErrorModal').foundation('reveal', 'open');
        }
        else {
          var elapsed = (new Date()).getTime() - startTime;
          var saveComplete = function() {
            $scope.isSaving   = false;
            $scope.isModified = false;
            $scope.trinket.lastUpdated = Date.now();
            delete(timers.save);
          }

          // ensure that the 'saving' state persists for at least 0.5 seconds
          timers.save = $timeout(saveComplete, Math.max(500 - elapsed, 0));
          $scope.timeSinceSave = moment(Date.now()).fromNow();
        }
      });

      libraryState.resetList();
    }
    else {
      // consider opening a modal or showing some other message?
      // in case trinketApi is never ready?
    }
  }

  $scope.messageUs = function() {
    // TODO: Intercom removed - link to support/contact page or remove from template
  }

  $scope.smile = function() {
    var startTime;
    $scope.isSnapping = true;
    startTime = (new Date()).getTime();
    $scope.trinket.takeSnapshot().then(function(result) {
      var elapsed = (new Date()).getTime() - startTime;
      var snapshotTaken = function() {
        $scope.isSnapping = false;
        delete(timers.snapshot);
      }

      timers.snapshot = $timeout(snapshotTaken, Math.max(500 - elapsed, 0));
    });

    libraryState.resetList();
  }

  $scope.addToFolder = function(folder) {
    // Optimistic update - change UI immediately
    $scope.trinket.folder = {
      folderId   : folder.id,
      name       : folder.name,
      folderSlug : folder.slug
    };
    $scope.trinketInFolder = true;

    $scope.trinket.addToFolder({ folderId : folder.id })
      .then(function() {
        libraryState.resetList();
      });
  }

  $scope.removeFromFolder = function(folder) {
    // Optimistic update - change UI immediately
    var previousFolder = $scope.trinket.folder;
    $scope.trinketInFolder = false;
    delete $scope.trinket.folder;

    $scope.trinket.removeFromFolder({ folderId : folder.id })
      .then(function() {
        libraryState.resetList();
      });
  }

  $scope.folderMessage = function(message, type) {
    $('#add-to-folder-messages').notify(
      message, { className : type }
    );
  }

  $scope.linkModal = function() {
    trinketShare.resetParams();

    if (trinketConfig.get('outputOnly').indexOf($scope.trinket.lang) >= 0
    ||  trinketConfig.get('toggleCode').indexOf($scope.trinket.lang) >= 0) {
      $('#shareDisplayOptions').show();
    } else {
      $('#shareDisplayOptions').hide();
    }

    if (trinketConfig.get('runOption')[$scope.trinket.lang]) {
      $('#shareRunOption').show();
    } else {
      $('#shareRunOption').hide();
    }

    // #108: only the Pyodide-backed embed reads ?runtime=. The library page
    // renders one share modal for every trinket type, so the choice is shown or
    // hidden here per trinket rather than at render time.
    if ($scope.runtimeOption) {
      $('#shareRuntimeOption').show();
    } else {
      $('#shareRuntimeOption').hide();
    }

    // The calculator layout is a glowscript feature; same per-trinket show/hide.
    if ($scope.calculatorOption) {
      $('#shareCalculatorOption').show();
    } else {
      $('#shareCalculatorOption').hide();
    }

    $('#showInstructionsShareToggle').attr('checked', false);
    if ($scope.trinket.lang === 'music') {
      $('#showInstructionsShareToggle').hide();
      $('label[for=showInstructionsShareToggle]').hide();
    } else {
      $('#showInstructionsShareToggle').show();
      $('label[for=showInstructionsShareToggle]').show();
    }

    $('#runOptionLink').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#runOptionLink').data('trinket-runMode',   $scope.runMode);
    $('#runOptionLink').val('');

    $('#runtimeOptionLink').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#runtimeOptionLink').data('trinket-runMode',   $scope.runMode);
    $('#runtimeOptionLink').val('');

    $('#calculatorOptionLink').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#calculatorOptionLink').data('trinket-runMode',   $scope.runMode);
    $('#calculatorOptionLink').val('');

    $('#displayOptionLink').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#displayOptionLink').data('trinket-runMode',   $scope.runMode);
    $('#displayOptionLink').val('');

    $('#shareUrl').text($scope.shareTrinketUrl);

    // need to change display options dropdown text if blocks
    if (/blocks/.test($scope.trinket.lang)) {
      $scope.blocksOrCode = 'blocks';
    }

    // update options
    $('ul#displayOptionTextList li').each(function() {
      $(this).find('span.blocksOrCode').text($scope.blocksOrCode);
      $('#displayOptionLink option[value="' + $(this).data('value') + '"]').text( $(this).text() );
    });

    $('#shareModal').foundation('reveal', 'open');
  }
  $scope.embedModal = function() {
    trinketShare.resetParams();

    if (trinketConfig.get('outputOnly').indexOf($scope.trinket.lang) >= 0
    ||  trinketConfig.get('toggleCode').indexOf($scope.trinket.lang) >= 0) {
      $('#embedDisplayOptions').show();
    } else {
      $('#embedDisplayOptions').hide();
    }

    if (trinketConfig.get('runOption')[$scope.trinket.lang]) {
      $scope.runOption = config.get('runOption')[trinket.lang];
      $('#embedRunOption').show();
    } else {
      $('#embedRunOption').hide();
    }

    // #108: only the Pyodide-backed embed reads ?runtime=; mirrors the show/hide
    // for #shareRuntimeOption in linkModal() above.
    if ($scope.runtimeOption) {
      $('#embedRuntimeOption').show();
    } else {
      $('#embedRuntimeOption').hide();
    }

    // The calculator layout is a glowscript feature; mirrors the show/hide for
    // #shareCalculatorOption in linkModal() above.
    if ($scope.calculatorOption) {
      $('#embedCalculatorOption').show();
    } else {
      $('#embedCalculatorOption').hide();
    }

    $('#autorunEmbedToggle').attr('checked', false);
    if (trinketConfig.get('autorun').indexOf($scope.trinket.lang) >= 0) {
      $('#autorunEmbedToggle').show();
      $('label[for=autorunEmbedToggle]').show();
    } else {
      $('#autorunEmbedToggle').hide();
      $('label[for=autorunEmbedToggle]').hide();
    }

    $('#hideGeneratedCodeEmbedToggle').attr('checked', false);
    if (trinketConfig.get('hideGeneratedCode').indexOf($scope.trinket.lang) >= 0) {
      $('#hideGeneratedCodeEmbedToggle').show();
      $('label[for=hideGeneratedCodeEmbedToggle]').show();
    } else {
      $('#hideGeneratedCodeEmbedToggle').hide();
      $('label[for=hideGeneratedCodeEmbedToggle]').hide();
    }

    $('#showInstructionsEmbedToggle').attr('checked', false);
    if ($scope.trinket.lang === 'music') {
      $('#showInstructionsEmbedToggle').hide();
      $('label[for=showInstructionsEmbedToggle]').hide();
    } else {
      $('#showInstructionsEmbedToggle').show();
      $('label[for=showInstructionsEmbedToggle]').show();
    }

    $('#runOptionEmbed').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#runOptionEmbed').data('trinket-runMode',   $scope.runMode);
    $('#runOptionEmbed').val('');

    $('#runtimeOptionEmbed').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#runtimeOptionEmbed').data('trinket-runMode',   $scope.runMode);
    $('#runtimeOptionEmbed').val('');

    $('#calculatorOptionEmbed').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#calculatorOptionEmbed').data('trinket-runMode',   $scope.runMode);
    $('#calculatorOptionEmbed').val('');

    $('#displayOptionEmbed').data('trinket-shortCode', $scope.trinket.shortCode);
    $('#displayOptionEmbed').data('trinket-runMode',   $scope.runMode);
    $('#displayOptionEmbed').val('');

    $('#embedCode').text($scope.shareEmbedCode);

    // need to change display options dropdown text if blocks
    if (/blocks/.test($scope.trinket.lang)) {
      $scope.blocksOrCode = 'blocks';
    }

    // update options
    $('ul#displayOptionTextList li').each(function() {
      $(this).find('span.blocksOrCode').text($scope.blocksOrCode);
      $('#displayOptionEmbed option[value="' + $(this).data('value') + '"]').text( $(this).text() );
    });

    $('#embedModal').foundation('reveal', 'open');
  }

  $scope.publishModal = function() {
    var slug;

    $('#slug-status').addClass('hide');
    $('#slug-status-text').empty();

    if (!$scope.trinket.slug || !$scope.trinket.slug.length) {
      slug = $scope.trinket.name.length
        ? getSlug($scope.trinket.name) // from speakingurl
        : $scope.trinket.lang + '-' + $scope.trinket.shortCode;

      $('#published-url').empty();

      updateSlug(slug);
    }
    else {
      slug = $scope.trinket.slug;
      $('#slug-icon-status').removeClass().addClass('fa fa-check-circle fa-lg success');
      updateSlugUrl();
    }

    $('#publish-slug').val(slug);

    if ($scope.trinket.published) {
      $('#publishTrinket').prop('disabled', true);
      $('#publishTrinket').addClass('disabled');
      $('#publishTrinket').html('<i class="fa fa-check"></i> Published');

      $('#unpublishTrinket').prop('disabled', false);
      $('#unpublishTrinket').removeClass('disabled');

      $('#publish-help').removeClass('hide');
    }
    else {
      $('#unpublishTrinket').prop('disabled', true);
      $('#unpublishTrinket').addClass('disabled');

      $('#publishTrinket').prop('disabled', false);
      $('#publishTrinket').removeClass('disabled');
      $('#publishTrinket').html('<i class="fa fa-book"></i> Publish');

      $('#publish-help').addClass('hide');
    }

    $('#publishModal').foundation('reveal', 'open');
  }

  var updateSlug = function(slug) {
    var resultClasses;
    $('#slug-icon-status').removeClass().addClass('fa fa-circle-o-notch fa-spin');

    slug = slug && slug.length ? slug : $('#publish-slug').val();

    trinketsApi.updateSlug($scope.trinket.id, slug)
      .then(function(result) {
        var updateUrl;

        if (result.available) {
          resultClasses = 'fa fa-check-circle fa-lg success';
          $scope.trinket.slug = result.slug;

          if ($scope.trinket.username) {
            updateUrl = updateSlugUrl;
          }

          $('#slug-status').addClass('hide');
          $('#slug-status-text').empty();

          if (!$scope.trinket.published && $('#publishTrinket').hasClass('disabled')) {
            $('#publishTrinket').prop('disabled', false);
            $('#publishTrinket').removeClass('disabled');
          }

          libraryState.resetList();
        }
        else {
          resultClasses = 'fa fa-times-circle fa-lg alert';

          var statusText;
          if (result.status === 400) {
            statusText = 'Names can only include lowercase letters, numbers, and hyphens.';
          }
          else if (result.status === 409) {
            statusText = 'You have another trinket using this name.';
          }
          else {
            statusText = 'This name could not be used.';
          }

          $('#slug-status').removeClass('hide');
          $('#slug-status-text').text(statusText);

          if (!$scope.trinket.slug) {
            $('#publishTrinket').prop('disabled', true);
            $('#publishTrinket').addClass('disabled');
          }
        }

        setTimeout(function() {
          $('#slug-icon-status').removeClass().addClass(resultClasses);

          // if updateUrl defined
          if (typeof this === 'function') {
            this();
          }
        }.bind(updateUrl), 250);
      }, function(err) {
        console.log('here?', err);
      });
  }

  function updateSlugUrl() {
    var publishedUrl = trinketConfig.getPublishedTrinketUrl($scope.trinket.username, $scope.trinket.slug);
    $('#published-url').attr('href', publishedUrl);
    $('#published-url').text(publishedUrl);
  }

  function publishTrinket(event) {
    if (!$(this).hasClass('disabled')) {
      // if valid slug...
      trinketsApi.publish($scope.trinket.id)
        .then(function() {
          $('#publishTrinket').prop('disabled', true);
          $('#publishTrinket').addClass('disabled');
          $('#publishTrinket').html('<i class="fa fa-check"></i> Published');

          $('#unpublishTrinket').prop('disabled', false);
          $('#unpublishTrinket').removeClass('disabled');

          $('#publish-help').removeClass('hide');

          $scope.trinket.published = true;
          libraryState.resetList();
        });
    }
  }

  function unpublishTrinket(event) {
    if (!$(this).hasClass('disabled')) {
      trinketsApi.unpublish($scope.trinket.id)
        .then(function() {
          $('#unpublishTrinket').prop('disabled', true);
          $('#unpublishTrinket').addClass('disabled');

          $('#publishTrinket').prop('disabled', false);
          $('#publishTrinket').removeClass('disabled');
          $('#publishTrinket').html('<i class="fa fa-book"></i> Publish');

          $('#publish-help').addClass('hide');

          $scope.trinket.published = false;
          libraryState.resetList();
        });
    }
  }

  var updateSlugOnChange = _.debounce(updateSlug, 500);

  $('#publish-slug').on('input', updateSlugOnChange);
  $('#publishTrinket').on('click', publishTrinket);
  $('#unpublishTrinket').on('click', unpublishTrinket);

  $scope.downloadTrinket = function() {
    $scope.trinketApi.onDownloadClick();
  }

  $scope.$watch('info.embedSize', function(newValue, oldValue) {
    if (newValue.height !== $scope.embedHeight) {
      $('#embed-code').removeClass($scope.embedHeightClass).addClass(newValue.class);
    }
    $scope.embedHeight = newValue.height;
    $scope.embedHeightClass = newValue.class;
    generateEmbedCode();
  });

  $scope.$watch('info.embedDisplayMenu', function(newValue, oldValue) {
    generateEmbedCode('displayOption');
  });
  $scope.$watch('info.embedRunMenu', function(newValue, oldValue) {
    generateEmbedCode('runOption');
  });
  $scope.$watch('info.embedRuntimeMenu', function(newValue, oldValue) {
    generateEmbedCode('runtimeOption');
  });
  $scope.$watch('info.embedLayoutMenu', function(newValue, oldValue) {
    generateEmbedCode('layoutOption');
  });

  $scope.$watch('info.embedStart', function(newValue, oldValue) {
    generateEmbedCode();
  });

  $scope.$watch('info.shareDisplayMenu', function(newValue, oldValue) {
    generateShareUrl('displayOption');
  });
  $scope.$watch('info.shareRunMenu', function(newValue, oldValue) {
    generateShareUrl('runOption');
  });
  $scope.$watch('info.shareRuntimeMenu', function(newValue, oldValue) {
    generateShareUrl('runtimeOption');
  });
  $scope.$watch('info.shareLayoutMenu', function(newValue, oldValue) {
    generateShareUrl('layoutOption');
  });

  function generateEmbedCode(calledFor) {
    var src         = $scope.embedUrl,
        params      = [],
        queryString = "";

    if ($scope.info.embedStart) {
      params.push('start=result');
    }

    if (calledFor === 'displayOption') {
      $scope.info.embedToggleCode = '';
      $scope.info.embedOutputOnly = '';

      if ($scope.info.embedDisplayMenu) {
        $scope.info[$scope.info.embedDisplayMenu] = true;
      }
    }

    if (calledFor === 'runOption') {
      $scope.info.embedRunOption = '';
      $scope.info.embedConsoleOption = '';

      if ($scope.info.embedRunMenu) {
        $scope.info[$scope.info.embedRunMenu] = true;
      }
    }

    if (calledFor === 'runtimeOption') {
      $scope.info.embedRuntimeWorker = '';
      $scope.info.embedRuntimeMain   = '';

      if ($scope.info.embedRuntimeMenu) {
        $scope.info[$scope.info.embedRuntimeMenu] = true;
      }
    }

    if (calledFor === 'layoutOption') {
      $scope.info.embedCalculator = '';

      if ($scope.info.embedLayoutMenu) {
        $scope.info[$scope.info.embedLayoutMenu] = true;
      }
    }

    if ($scope.info.embedOutputOnly) {
      params.push('outputOnly=true');
    }
    else if ($scope.info.embedToggleCode) {
      params.push('toggleCode=true');
    }

    if ($scope.info.embedRunOption) {
      params.push('runOption=run');
    }
    else if ($scope.info.embedConsoleOption) {
      params.push('runOption=console');
    }

    // #108, mirrored from generateShareUrl: guarded by runtimeOption as well as
    // the selection, so a hidden control (a trinket type that ignores ?runtime=)
    // can never contribute a parameter.
    if ($scope.runtimeOption && $scope.info.embedRuntimeWorker) {
      params.push('runtime=worker');
    }
    else if ($scope.runtimeOption && $scope.info.embedRuntimeMain) {
      params.push('runtime=main');
    }

    // The calculator layout IS a runMode, so — mirroring generateShareUrl — it
    // takes the place of the one the trinket is being viewed in rather than
    // being appended alongside it.
    if ($scope.calculatorOption && $scope.info.embedCalculator) {
      params.push('runMode=calculator');
    }
    else if ($scope.runMode) {
      params.push('runMode=' + $scope.runMode);
    }

    queryString = params.join('&');

    if (queryString.length) {
      src += '?' + queryString;
    }

    $scope.embedCode = '<iframe src="' + src + '" width="' + $scope.embedWidth + '%" height="' + $scope.embedHeight + '" frameborder="0" marginwidth="0" marginheight="0" allowfullscreen></iframe>';
    $scope.shareEmbedCode = $scope.embedCode;

    return $scope.embedCode;
  }

  function generateShareUrl(calledFor) {
    var params      = [],
        queryString = "";

    if ($scope.trinketUrl) {
      if (calledFor === 'displayOption') {
        $scope.info.shareToggleCode = '';
        $scope.info.shareOutputOnly = '';

        if ($scope.info.shareDisplayMenu) {
          $scope.info[$scope.info.shareDisplayMenu] = true;
        }
      }

      if (calledFor === 'runOption') {
        $scope.info.shareRunOption = '';
        $scope.info.shareConsoleOption = '';

        if ($scope.info.shareRunMenu) {
          $scope.info[$scope.info.shareRunMenu] = true;
        }
      }

      if (calledFor === 'runtimeOption') {
        $scope.info.shareRuntimeWorker = '';
        $scope.info.shareRuntimeMain   = '';

        if ($scope.info.shareRuntimeMenu) {
          $scope.info[$scope.info.shareRuntimeMenu] = true;
        }
      }

      if (calledFor === 'layoutOption') {
        $scope.info.shareCalculator = '';

        if ($scope.info.shareLayoutMenu) {
          $scope.info[$scope.info.shareLayoutMenu] = true;
        }
      }

      if ($scope.info.shareOutputOnly) {
        params.push('outputOnly=true');
      }
      else if ($scope.info.shareToggleCode) {
        params.push('toggleCode=true');
      }

      if ($scope.info.shareRunOption) {
        params.push('runOption=run');
      }
      else if ($scope.info.shareConsoleOption) {
        params.push('runOption=console');
      }

      // #108. Guarded by runtimeOption as well as the selection: the fieldset is
      // hidden for trinket types that ignore ?runtime=, and a hidden control must
      // never contribute a parameter — a stale selection carried over from a
      // previously-viewed trinket would otherwise leak into this URL.
      if ($scope.runtimeOption && $scope.info.shareRuntimeWorker) {
        params.push('runtime=worker');
      }
      // The other direction, which matters once a deploy turns the worker on and
      // it becomes the default: without this the control could only ask for what
      // the site already does. A program the async transform cannot rewrite needs
      // a way back to the main thread that isn't hand-editing the URL.
      else if ($scope.runtimeOption && $scope.info.shareRuntimeMain) {
        params.push('runtime=main');
      }

      // The calculator layout IS a runMode, so it takes the place of the one the
      // trinket is being viewed in rather than being appended alongside it.
      if ($scope.calculatorOption && $scope.info.shareCalculator) {
        params.push('runMode=calculator');
      }
      else if ($scope.runMode) {
        params.push('runMode=' + $scope.runMode);
      }

      queryString = params.join('&');

      if ($scope.trinketUrl.indexOf('?') > 0) {
        $scope.trinketUrl = $scope.trinketUrl.substring(0, $scope.trinketUrl.indexOf('?'));
      }

      if (queryString.length) {
        $scope.trinketUrl += '?' + queryString;
      }

      $scope.shareTrinketUrl = $scope.trinketUrl;
    }
  }

  $scope.copyToClipboard = function(code) {
    $('#copiedMessage').trigger('mouseenter.fndtn.tooltip');

    timers.copy = $timeout(function() {
      $('#copiedMessage').trigger('mouseleave.fndtn.tooltip');
      delete(timers.copy);
    }, 3000, false);

    return code;
  }

  function setTrinket(trinket) {
    $state.go('detail.embed');

    $document[0].title = trinket.name || ("Untitled " + trinket.lang + " trinket");
    $scope.canSave    = true;
    $scope.isOwner    = trinket._owner === $('#userdata').data('user-id');
    $scope.trinket    = trinket;
    $scope.trinketUrl = $scope.shareTrinketUrl = config.getUrl(trinket.lang + '/' + $stateParams.shortCode);
    $scope.embedUrl   = config.getUrl('embed/' + trinket.lang + '/' + $stateParams.shortCode);

    $scope.iframeUrl  = $scope.embedUrl + '?noSharing=true&noStorage=true&inLibrary=true'
                      + ($stateParams.go  ? '&start=result' : '')
                      + ($stateParams._3d ? '&_3d=true'     : '');

    $scope.timeSinceSave = moment(trinket.lastUpdated).fromNow();

    var permission = ['create', $scope.trinket.lang, 'trinket'].join('-');
    if (roles.hasPermission(permission)) {
      $scope.canCopy = true;
    }

    if (config.get('autorun').indexOf(trinket.lang) >= 0) {
      $scope.autorunOption = true;
    }
    if (config.get('outputOnly').indexOf(trinket.lang) >= 0) {
      $scope.outputOnlyOption = true;
    }
    if (config.get('toggleCode').indexOf(trinket.lang) >= 0) {
      $scope.toggleCodeOption = true;
    }
    if (config.get('runOption')[trinket.lang]) {
      $scope.runOption = config.get('runOption')[trinket.lang];
    }
    // #108: offer the runtime choice only where the embed actually reads
    // ?runtime=. Assigned rather than conditionally set to true, so switching
    // from a python3 trinket to (say) a glowscript one hides it again.
    $scope.runtimeOption = (config.get('runtimeOption') || []).indexOf(trinket.lang) >= 0;
    $scope.info.shareRuntimeMenu   = '';
    $scope.info.shareRuntimeWorker = '';
    $scope.info.shareRuntimeMain   = '';
    // Embed-side mirror, cleared here for the same reason.
    $scope.info.embedRuntimeMenu   = '';
    $scope.info.embedRuntimeWorker = '';
    $scope.info.embedRuntimeMain   = '';
    // Same shape for the calculator layout: offered only where it is implemented,
    // and cleared here so a choice cannot follow the user to another trinket.
    $scope.calculatorOption = (config.get('calculatorOption') || []).indexOf(trinket.lang) >= 0;
    $scope.info.shareLayoutMenu = '';
    $scope.info.shareCalculator = '';
    // Embed-side mirror, cleared here for the same reason.
    $scope.info.embedLayoutMenu = '';
    $scope.info.embedCalculator = '';
    $scope.extraOptions = $scope.autorunOption || $scope.outputOnlyOption || $scope.toggleCodeOption;

    if (config.get('downloadable').indexOf(trinket.lang) >= 0) {
      $scope.downloadable = true;
    }

    if ($scope.externalInit) {
      $scope.iframeUrl += '&externalInit=true';
    }

    if (trinket.lang === 'music') {
      $scope.info.embedSize = $scope.embedSizes[1];
    }

    $('#runOptionLink').val('');
    $('#runOptionEmbed').val('');
    $('#runtimeOptionLink').val('');
    $('#calculatorOptionLink').val('');
    $('#runtimeOptionEmbed').val('');
    $('#calculatorOptionEmbed').val('');

    $('#displayOptionLink').val('');
    $('#displayOptionEmbed').val('');

    generateEmbedCode();

    if ($scope.trinket.folder && $scope.trinket.folder.folderId) {
      $scope.trinketInFolder = true;
    }
  }

  $scope.$watch('trinketApi', function(newValue, oldValue) {
    if (newValue) {
      if ($scope.externalInit) {
        newValue.initialize(libraryState.lastTrinket);
      }
      $scope.isModified = newValue.isDirty() || newValue.viewingDraft();
      $scope.apiReady   = true;
      $scope.saveError  = false;
    }
  });

  $scope.$watch('runMode', function(newValue, oldValue) {
    generateShareUrl();
    generateEmbedCode();
  });

  var matchingTrinkets = $filter('filter')(libraryState.trinkets || [], {shortCode: $stateParams.shortCode}, true);
  if (matchingTrinkets.length) {
    setTrinket(matchingTrinkets[0]);
  }
  else {
    trinketsApi.getOne($stateParams.shortCode)
      .then(setTrinket)
      .catch(function(err) {
        // Trinket not found or deleted - redirect to list
        $state.go('list');
      });
  }

  if (!$scope.folders) {
    foldersApi.getList()
      .then(function(folders) {
        $scope.folders = folders;
      });
  }
}]

);
